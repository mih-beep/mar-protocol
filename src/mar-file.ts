/**
 * Le fichier `.mar` : toute une mémoire (une session, ou toutes) dans UN fichier portable, que l'utilisateur possède.
 *
 * Format : une archive ZIP binaire (compressée, donc illisible dans un éditeur de texte) :
 *   manifest.json                 version, date, sessions (tête, nombre de checkpoints et de messages), médias, empreinte
 *                                 de chaque fichier, empreinte globale
 *   checkpoints/<session>.jsonl   une ligne par checkpoint, du plus ancien au plus récent : {cp, messages}
 *   media/<sha256>                (optionnel) les fichiers médias, sinon seulement leurs empreintes dans le manifeste
 *
 * Intégrité : à la lecture, TOUT est recalculé (empreinte de chaque fichier, empreinte globale, hash de chaque checkpoint,
 * racine de Merkle de chaque lot, chaque maillon, chaque tête). Un seul octet modifié = refus, avec le nom du fichier ou du checkpoint.
 * Limite à connaître : un fichier cohérent en interne prouve qu'il n'a pas été retouché, pas qu'il est l'historique que vous
 * avez réellement tenu (quelqu'un peut en fabriquer un autre, entièrement cohérent). Notez la tête de vos sessions ailleurs, ou
 * ancrez-la (MARAnchor), et comparez avec `expectedHeads`.
 *
 * Import : n'écrase jamais. Une session absente est ajoutée ; une session présente dont le fichier prolonge la tête locale est
 * prolongée ; si la tête locale est déjà plus avancée, rien ne change ; si les deux ont divergé (même session, historiques
 * différents) c'est un CONFLIT : l'identifiant de session est dans le hash de chaque checkpoint, on ne peut donc pas
 * « renommer » ; l'utilisateur choisit de garder sa version locale (la session du fichier est ignorée) ou d'annuler tout l'import.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { marVerifyCheckpoint, marVerifyLink, type MARCheckpoint } from './mar-core.js';
import { parentKeyOf, rootOf, type MARStore } from './store.js';
import { marFindMedia, marMediaRefs, sha256Hex, type MARMediaRef, type MARMediaStore } from './media.js';
import { zipRead, zipWrite, MARZipError, type MARZipEntry } from './zip.js';
import { marSignDigest, marVerifyDigestSignature, type MARDigestSignature } from './signature.js';
import { marKvPeek, MARKVError, MAR_KV_WARN_BYTES, type MARKVSource, type MARKVStore } from './kvcache.js';
import { marCheckAnchor, MARFileAnchorError, type MARAnchorCheck, type MARAnchorFile } from './anchor-file.js';
import { byCodepoint, SESSION_RE, assertNewSession, SessionNameError } from './portable.js';


/** Clé HMAC minimale (octets), comme pour MARRegulatedStorage. */
export const MAR_FILE_MIN_HMAC_BYTES = 32;

export const MAR_FILE_FORMAT = 'MAR-FILE';
export const MAR_FILE_VERSION = 2;
/** Version écrite quand le fichier porte des caches KV (v3). Un fichier sans cache reste en version 2, lisible par MAR 2.x. */
export const MAR_FILE_VERSION_KV = 3;
/** Version d'intégrité écrite par défaut : l'empreinte couvre tout le manifeste sémantique. Absente = algorithme historique (v2 et v3). */
export const MAR_FILE_INTEGRITY_V4 = 4;
const HASH = /^[0-9a-f]{64}$/;

export class MARFileError extends Error {
  constructor(message: string) { super(message); this.name = 'MARFileError'; }
}

export interface MARFileSession { id: string; head: { hash: string; depth: number }; checkpoints: number; messages: number; /** Ancêtre d'une autre session exportée, inclus pour que la chaîne se vérifie. */ linked?: true }
/**
 * Cache KV scellé, optionnel. Par défaut seule l'EMPREINTE est dans le `.mar` (`embedded: false`) : les octets restent dans le magasin local.
 * Avec `embedded: true`, `file` est dans `files` (couvert par l'empreinte globale et la signature). Dans les deux cas l'entrée elle-même
 * est couverte par `globalHash`.
 */
export interface MARFileKV { embedded: boolean; /** Présent seulement si `embedded`. */ file?: string; /** SHA-256 de l'enveloppe `.kvc`. */ envelopeSha256: string; /** SHA-256 des octets du moteur. */ blobSha256: string; /** Taille du blob du moteur. */ bytes: number; modelFingerprint: string; source: MARKVSource; engine: string; engineVersion: string; tokens: number }
export interface MARFileMedia extends MARMediaRef { included: boolean }
export interface MARFileManifest {
  format: typeof MAR_FILE_FORMAT; version: number; exportedAt: string; agent: string;
  /** Version d'intégrité (4 = projection complète du manifeste). Absente = algorithme historique des fichiers v2 et v3. */
  integrityVersion?: typeof MAR_FILE_INTEGRITY_V4;
  sessions: MARFileSession[]; media: MARFileMedia[];
  /** Caches KV (version 3 seulement). Absent = aucun cache ; la source brute reste dans `sessions` et `media`. */
  kv?: MARFileKV[];
  /** SHA-256 de chaque fichier de l'archive (hors manifeste). */
  files: Record<string, string>;
  /** SHA-256 de l'ensemble : fichiers, têtes, médias. */
  globalHash: string;
  /** Signature Ed25519 de `globalHash` (donc des têtes, des fichiers, de la date et de l'agent). Absente si l'export n'a pas été signé. */
  seal?: MARDigestSignature;
  /** Signatures supplémentaires (multi-signataire) de `globalHash`, dans le même domaine que `seal`. */
  cosigns?: MARDigestSignature[];
  /** HMAC-SHA256 de `globalHash` avec une clé secrète partagée (mode régulé). Absent si aucune clé n'a été fournie. */
  hmac?: string;
}

const hmacOf = (key: string | Uint8Array, globalHash: string): string => {
  const k = typeof key === 'string' ? Buffer.from(key, 'utf8') : Buffer.from(key);
  if (k.length < MAR_FILE_MIN_HMAC_BYTES) throw new MARFileError(`clé HMAC trop courte (${MAR_FILE_MIN_HMAC_BYTES} octets minimum)`);
  return crypto.createHmac('sha256', k).update(`MAR/2:file-hmac:${globalHash}`).digest('hex');
};
const sameHex = (a: string, b: string): boolean => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Réglages de confiance à la lecture. Sans eux, le fichier est vérifié pour sa cohérence interne seulement. */
export interface MARTrustOptions {
  /** Clé publique Ed25519 (hex DER SPKI) de confiance : le fichier DOIT être signé par elle. Une chaîne non signée ou re-signée par un tiers est refusée. */
  trustedPublicKey?: string;
  /** Plusieurs clés de confiance (k parmi n) : avec `threshold`, au moins k signataires DISTINCTS de cette liste doivent avoir signé. Ajoutée à `trustedPublicKey` s'il est donné. */
  trustedPublicKeys?: readonly string[];
  /** Nombre minimal de signatures de confiance (défaut 1). */
  threshold?: number;
  /** Identifiants (`keyId`) de clés révoquées (voir `marParseRevocations`) : leurs signatures ne comptent pas, et un fichier dont toutes les signatures sont révoquées est refusé. */
  revoked?: ReadonlySet<string>;
  /** Exige une signature (de n'importe quelle clé). Implicite avec `trustedPublicKey`. */
  requireSignature?: boolean;
  /** Clé HMAC partagée : le fichier DOIT porter un HMAC correct. */
  hmacKey?: string | Uint8Array;
  /** Ancre externe : le fichier doit atteindre les têtes ancrées (sinon rollback, troncature ou historique différent). */
  anchor?: MARAnchorFile;
  /** Avec une ancre : exiger exactement le fichier ancré (octet pour octet). */
  strictAnchor?: boolean;
}
export interface MARTrustReport {
  signature: 'none' | 'valid-untrusted' | 'trusted';
  /** Tous les signataires : clé, confiance, révocation. */
  signers?: { keyId: string; publicKey: string; trusted: boolean; revoked: boolean }[];
  /** Signatures de confiance non révoquées (distinctes). */
  trustedCount?: number;
  keyId?: string;
  publicKey?: string;
  hmac: 'none' | 'unchecked' | 'valid';
  anchor?: MARAnchorCheck[];
}

const globalHashOf = (m: Pick<MARFileManifest, 'files' | 'sessions' | 'media' | 'agent' | 'exportedAt' | 'kv'>, version: number = MAR_FILE_VERSION): string =>
  sha256Hex(Buffer.from(JSON.stringify([MAR_FILE_FORMAT, version, m.agent, m.exportedAt, Object.entries(m.files).sort(([a], [b]) => (a < b ? -1 : 1)), m.sessions.map((s) => [s.id, s.head.hash, s.checkpoints, s.messages]), m.media.map((x) => [x.sha256, x.bytes, x.included]), ...(m.kv ? [m.kv.map((k) => [k.embedded, k.file ?? null, k.envelopeSha256, k.blobSha256, k.bytes, k.modelFingerprint, k.source.kind, k.source.sha256, k.engine, k.engineVersion, k.tokens])] : [])]), 'utf8'));

/**
 * Empreinte v4 : projection COMPLÈTE du manifeste (chaque champ sémantique, dont `depth`, `linked`, `mime`, `name`).
 * Domaine `MAR/4:file-global` : un fichier v4 ne se relit pas avec l'algorithme historique, donc retirer `integrityVersion` échoue.
 */
const globalHashV4 = (m: Pick<MARFileManifest, 'files' | 'sessions' | 'media' | 'agent' | 'exportedAt' | 'kv' | 'version'>): string =>
  sha256Hex(Buffer.from(JSON.stringify([
    'MAR/4:file-global', MAR_FILE_FORMAT, MAR_FILE_INTEGRITY_V4, m.version, m.agent, m.exportedAt,
    Object.entries(m.files).sort(([a], [b]) => (a < b ? -1 : 1)),
    m.sessions.map((s) => [s.id, s.head.hash, s.head.depth, s.checkpoints, s.messages, s.linked === true]),
    m.media.map((x) => [x.sha256, x.bytes, x.included, x.mime ?? null, x.name ?? null]),
    m.kv ? m.kv.map((k) => [k.embedded, k.file ?? null, k.envelopeSha256, k.blobSha256, k.bytes, k.modelFingerprint, k.source.kind, k.source.sha256, k.engine, k.engineVersion, k.tokens]) : null
  ]), 'utf8'));

/** Clés autorisées en v4 : un champ inconnu serait un champ non couvert par l'empreinte, donc il fait échouer la lecture. */
const V4_KEYS = {
  top: new Set(['format', 'version', 'integrityVersion', 'exportedAt', 'agent', 'sessions', 'media', 'kv', 'files', 'globalHash', 'seal', 'cosigns', 'hmac']),
  session: new Set(['id', 'head', 'checkpoints', 'messages', 'linked']),
  media: new Set(['sha256', 'bytes', 'included', 'mime', 'name']),
  kv: new Set(['embedded', 'file', 'envelopeSha256', 'blobSha256', 'bytes', 'modelFingerprint', 'source', 'engine', 'engineVersion', 'tokens']),
};
const isCount = (v: unknown): boolean => Number.isSafeInteger(v) && (v as number) >= 0;

/** Version d'intégrité lue : absente = historique ; 4 = projection complète ; autre = refus clair (fichier d'une version plus récente). */
function integrityOf(m: Record<string, unknown>): typeof MAR_FILE_INTEGRITY_V4 | undefined {
  if (m.integrityVersion === undefined) return undefined;
  if (m.integrityVersion === MAR_FILE_INTEGRITY_V4) return MAR_FILE_INTEGRITY_V4;
  throw new MARFileError(`Version d'intégrité inconnue (${JSON.stringify(m.integrityVersion)}) : ce fichier demande une version plus récente de MAR. Mettez MAR à jour.`);
}

/** Contrôle de forme du manifeste v4, avant tout calcul d'empreinte : clés connues, types stricts. */
function checkManifestV4(m: Record<string, unknown>): void {
  const bad = (what: string): MARFileError => new MARFileError(`Ce fichier a été altéré (${what}).`);
  for (const k of Object.keys(m)) if (!V4_KEYS.top.has(k)) throw bad(`champ inconnu dans le manifeste : ${k}`);
  for (const s of m.sessions as unknown[]) {
    if (!isObj(s)) throw bad('session invalide');
    for (const k of Object.keys(s)) if (!V4_KEYS.session.has(k)) throw bad(`champ inconnu dans une session : ${k}`);
    if (typeof s.id !== 'string' || !SESSION_RE.test(s.id)) throw bad('identifiant de session invalide');
    if (!isObj(s.head) || typeof s.head.hash !== 'string' || !HASH.test(s.head.hash) || !isCount(s.head.depth)) throw bad('tête de session invalide');
    if (!isCount(s.checkpoints) || !isCount(s.messages)) throw bad('compteurs de session invalides');
    if (s.linked !== undefined && s.linked !== true) throw bad('indicateur linked invalide');
  }
  for (const x of m.media as unknown[]) {
    if (!isObj(x)) throw bad('média invalide');
    for (const k of Object.keys(x)) if (!V4_KEYS.media.has(k)) throw bad(`champ inconnu dans un média : ${k}`);
    if (typeof x.sha256 !== 'string' || !HASH.test(x.sha256) || !isCount(x.bytes) || typeof x.included !== 'boolean') throw bad('référence de média invalide');
    for (const k of ['mime', 'name'] as const) if (x[k] !== undefined && (typeof x[k] !== 'string' || x[k].length > 255)) throw bad(`${k} de média invalide`);
  }
  if (m.kv !== undefined) {
    if (!Array.isArray(m.kv)) throw bad('caches KV invalides');
    for (const k of m.kv as unknown[]) {
      if (!isObj(k) || !isObj(k.source)) throw bad('cache KV invalide');
      for (const key of Object.keys(k)) if (!V4_KEYS.kv.has(key)) throw bad(`champ inconnu dans un cache KV : ${key}`);
    }
  }
}

/** La source d'un cache est-elle scellée dans cette archive ? Média : sa référence ; texte : empreinte du message scellé ou de son `content`. */
/** Statut d'une source de cache dans cette archive : scellée, média référencé mais non embarqué, ou absente. */
type KVSourceStatus = 'sealed' | 'media-not-embedded' | 'absent';
function kvSourceStatus(media: readonly { sha256: string; included: boolean }[], collected: Iterable<{ messages: string[] }>): (s: MARKVSource) => KVSourceStatus {
  const m = new Map(media.map((x) => [x.sha256, x.included] as const));
  let texts: Set<string> | undefined;
  return (s) => {
    if (s.kind === 'media') { const inc = m.get(s.sha256); return inc === undefined ? 'absent' : inc ? 'sealed' : 'media-not-embedded'; }
    if (!texts) {
      texts = new Set();
      for (const c of collected) for (const msg of c.messages) {
        texts.add(sha256Hex(Buffer.from(msg, 'utf8')));
        try {
          const o = JSON.parse(msg) as { content?: unknown; source?: { sha256?: unknown } };
          if (typeof o.content === 'string') texts.add(sha256Hex(Buffer.from(o.content, 'utf8')));
          if (typeof o.source?.sha256 === 'string') texts.add(o.source.sha256); // document ingéré : SHA-256 du fichier d'origine
        } catch { /* message non JSON : seul son empreinte compte */ }
      }
    }
    return texts.has(s.sha256) ? 'sealed' : 'absent';
  };
}

// --- exploration -----------------------------------------------------------------------------------------------------
export interface MARStoreScan {
  sessions: { id: string; depth: number; checkpoints: number; messages: number }[];
  messages: number;
  media: MARMediaRef[];
  /** Dont images (type MIME image/*). */
  images: number;
}

interface Collected { cp: MARCheckpoint; messages: string[] }

function collect(store: MARStore, sessions: readonly string[]): Map<string, Collected> {
  const all = new Map<string, Collected>();
  for (const id of sessions) {
    const head = store.verifiedHead(id); // lève si la chaîne est altérée : on n'exporte pas un état douteux
    if (!head) throw new MARFileError(`session inconnue ou vide : ${id}`);
    for (let cp: MARCheckpoint | undefined = head; cp && !all.has(cp.hash); ) {
      const messages = store.contentOf(cp.hash);
      if (!messages) throw new MARFileError(`contenu scellé absent pour le checkpoint ${cp.hash}`);
      all.set(cp.hash, { cp, messages: [...messages] });
      const key = parentKeyOf(cp);
      cp = key === null ? undefined : store.lookup(key);
    }
  }
  return all;
}

/** Ce qu'un export contiendrait : sessions, messages, médias référencés. Sert à poser les bonnes questions à l'utilisateur. */
export function marScanStore(store: MARStore, sessions: readonly string[] | 'all'): MARStoreScan {
  const ids = sessions === 'all' ? [...store.tabs()].sort() : [...sessions];
  const media = new Map<string, MARMediaRef>();
  const out: MARStoreScan['sessions'] = [];
  let messages = 0;
  for (const id of ids) {
    const part = collect(store, [id]);
    let n = 0; let cps = 0;
    for (const { cp, messages: ms } of part.values()) {
      if (cp.sessionId !== id) continue;
      cps++; n += ms.length;
      for (const m of ms) for (const r of marMediaRefs(m)) if (!media.has(r.sha256)) media.set(r.sha256, r);
    }
    out.push({ id, depth: store.headOf(id)?.depth ?? 0, checkpoints: cps, messages: n });
    messages += n;
  }
  const refs = [...media.values()];
  return { sessions: out, messages, media: refs, images: refs.filter((r) => r.mime?.startsWith('image/')).length };
}

// --- export ----------------------------------------------------------------------------------------------------------
export interface MARExportFileOptions {
  /** Sessions à exporter, ou 'all' : tous les onglets du store (conversations et bibliothèques de documents). */
  sessions: readonly string[] | 'all';
  /** Nom de l'agent, pour le nom de fichier proposé. Défaut : « assistant ». */
  agent?: string;
  /** Magasin des fichiers médias (nécessaire pour les inclure). */
  media?: MARMediaStore;
  /** Inclure les fichiers médias (plus lourd) ou seulement leurs empreintes (plus léger). Une fonction reçoit le scan et décide. Défaut : non. */
  includeMedia?: boolean | ((scan: MARStoreScan) => boolean | Promise<boolean>);
  now?: Date;
  /** Clé privée Ed25519 (hex PKCS#8) : signe le sceau global. Voir `marGenerateSigningKeys`. Jamais écrite dans le fichier. */
  signingKey?: string;
  /** Clés privées supplémentaires : chacune signe le sceau global (k-of-n à la vérification). */
  signingKeys?: readonly string[];
  /** Clé secrète partagée (32 octets minimum) : ajoute un HMAC du sceau global (mode régulé). */
  hmacKey?: string | Uint8Array;
  /** Caches KV (octets `.kvc`) à sceller à côté de la source brute. Chacun doit se rapporter à un média ou à un texte de cette archive. */
  kvCaches?: readonly Buffer[];
  /** Ignore (sans erreur) les caches dont la source n'est pas dans l'archive, au lieu de refuser l'export. */
  kvSkipUnrelated?: boolean;
  /** Embarquer les octets des caches dans le fichier (OPT-IN). Défaut : seulement leur empreinte. Alerte si le total dépasse 500 Mo (`kvWarnings`). */
  kvEmbed?: boolean;
  /** Seuil d'alerte de l'embarquement, en octets (défaut 500 Mo ; abaissé dans les tests). */
  kvWarnBytes?: number;
}
export interface MARExportFileResult {
  bytes: Buffer;
  manifest: MARFileManifest;
  /** Nom proposé : `<agent>-<AAAA-MM-JJ>.mar`. */
  defaultName: string;
  scan: MARStoreScan;
  mediaIncluded: number;
  /** Médias que l'utilisateur voulait inclure mais dont le fichier est absent ou altéré sur cet appareil : seule leur empreinte est écrite. */
  mediaUnavailable: MARMediaRef[];
  /** Alertes (par exemple caches KV embarqués de plus de 500 Mo). */
  kvWarnings: string[];
}

export const marSafeAgentName = (s: string): string => s.normalize('NFKD').replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'assistant';

export async function marExportFile(store: MARStore, options: MARExportFileOptions): Promise<MARExportFileResult> {
  const scan = marScanStore(store, options.sessions);
  if (scan.sessions.length === 0) throw new MARFileError('rien à exporter : aucune session scellée');
  const requested = scan.sessions.map((s) => s.id);
  const collected = collect(store, requested);
  const now = options.now ?? new Date();

  let include = false;
  if (scan.media.length > 0) include = typeof options.includeMedia === 'function' ? await options.includeMedia(scan) : options.includeMedia === true;
  const entries: MARZipEntry[] = [];
  const files: Record<string, string> = {};
  const add = (name: string, data: Buffer): void => { entries.push({ name, data }); files[name] = sha256Hex(data); };

  const bySession = new Map<string, Collected[]>();
  for (const c of collected.values()) bySession.set(c.cp.sessionId, [...(bySession.get(c.cp.sessionId) ?? []), c]);
  const sessions: MARFileSession[] = [];
  for (const id of [...bySession.keys()].sort()) {
    const list = bySession.get(id)!.sort((a, b) => a.cp.depth - b.cp.depth);
    const head = list[list.length - 1].cp;
    add(`checkpoints/${id}.jsonl`, Buffer.from(list.map((c) => JSON.stringify({ cp: c.cp, messages: c.messages })).join('\n') + '\n', 'utf8'));
    sessions.push({ id, head: { hash: head.hash, depth: head.depth }, checkpoints: list.length, messages: list.reduce((n, c) => n + c.messages.length, 0), ...(requested.includes(id) ? {} : { linked: true as const }) });
  }
  const media: MARFileMedia[] = [];
  const mediaUnavailable: MARMediaRef[] = [];
  let mediaIncluded = 0;
  for (const ref of [...scan.media].sort((a, b) => (a.sha256 < b.sha256 ? -1 : 1))) {
    let data: Buffer | undefined;
    if (include && options.media) { try { data = options.media.read(ref.sha256); } catch { data = undefined; } }
    if (data && data.length === ref.bytes) { add(`media/${ref.sha256}`, data); mediaIncluded++; media.push({ ...ref, included: true }); }
    else { if (include) mediaUnavailable.push(ref); media.push({ ...ref, included: false }); }
  }
  const agent = marSafeAgentName(options.agent ?? 'assistant');
  const kv: MARFileKV[] = [];
  const kvWarnings: string[] = [];
  let embeddedBytes = 0;
  if (options.kvCaches?.length) {
    const sourceStatus = kvSourceStatus(media, collected.values());
    for (const kb of options.kvCaches) {
      let h;
      try { h = marKvPeek(kb); } catch (err) { if (err instanceof MARKVError) throw new MARFileError(`cache KV refusé : ${err.message}`); throw err; }
      const status = sourceStatus(h.source);
      if (status === 'absent') {
        if (options.kvSkipUnrelated) continue;
        throw new MARFileError(`cache KV refusé : sa source (${h.source.kind} ${h.source.sha256.slice(0, 12)}…) n'est pas dans l'archive (la source brute doit être scellée avec le cache)`);
      }
      if (status === 'media-not-embedded') kvWarnings.push(`cache KV sur un média non embarqué (${h.source.sha256.slice(0, 12)}…) : il ne sera pas réinjecté à l'import, seule son empreinte est gardée`);
      const envelopeSha256 = sha256Hex(kb);
      if (kv.some((k) => k.envelopeSha256 === envelopeSha256)) continue; // même cache donné deux fois
      const embedded = options.kvEmbed === true;
      const file = `kvcache/${envelopeSha256}.kvc`;
      if (embedded) { add(file, kb); embeddedBytes += kb.length; }
      kv.push({ embedded, ...(embedded ? { file } : {}), envelopeSha256, blobSha256: h.blobSha256, bytes: h.blobBytes, modelFingerprint: h.modelFingerprint, source: h.source, engine: h.engine, engineVersion: h.engineVersion, tokens: h.tokens });
    }
    if (embeddedBytes > (options.kvWarnBytes ?? MAR_KV_WARN_BYTES)) kvWarnings.push(`les caches KV embarqués pèsent ${(embeddedBytes / 1024 ** 2).toFixed(1)} Mo (au-dessus du seuil de ${((options.kvWarnBytes ?? MAR_KV_WARN_BYTES) / 1024 ** 2).toFixed(0)} Mo) : le fichier sera très lourd ; sans --with-kv seule l'empreinte est gardée`);
    kv.sort((a, b) => (a.envelopeSha256 < b.envelopeSha256 ? -1 : 1));
  }
  const version = kv.length ? MAR_FILE_VERSION_KV : MAR_FILE_VERSION;
  const partial = { agent, exportedAt: now.toISOString(), files, sessions, media, ...(kv.length ? { kv } : {}) };
  const globalHash = globalHashV4({ ...partial, version });
  const signatures: MARDigestSignature[] = [];
  for (const k of [options.signingKey, ...(options.signingKeys ?? [])]) {
    if (k === undefined) continue;
    const sg = marSignDigest('file-seal', globalHash, k);
    if (!signatures.some((x) => x.publicKey === sg.publicKey)) signatures.push(sg); // une clé ne signe qu'une fois
  }
  const manifest: MARFileManifest = {
    format: MAR_FILE_FORMAT, version, integrityVersion: MAR_FILE_INTEGRITY_V4, ...(kv.length ? { kv } : {}), exportedAt: partial.exportedAt, agent, sessions, media, files, globalHash,
    ...(signatures.length ? { seal: signatures[0] } : {}),
    ...(signatures.length > 1 ? { cosigns: signatures.slice(1) } : {}),
    ...(options.hmacKey ? { hmac: hmacOf(options.hmacKey, globalHash) } : {})
  };
  const bytes = zipWrite([{ name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 1), 'utf8') }, ...entries]);
  return { bytes, manifest, defaultName: `${agent}-${now.toISOString().slice(0, 10)}.mar`, scan, mediaIncluded, mediaUnavailable, kvWarnings };
}

// --- lecture et vérification -----------------------------------------------------------------------------------------
export interface MARFileContent {
  manifest: MARFileManifest;
  /** Tous les checkpoints du fichier, par hash. */
  checkpoints: Map<string, Collected & { session: string }>;
  /** Fichiers médias inclus, par empreinte. */
  mediaFiles: Map<string, Buffer>;
  /** Caches KV, par SHA-256 du fichier `.kvc` (en-tête vérifié ; les tenseurs le sont à l'injection). */
  kvFiles: Map<string, Buffer>;
  /** Caches KV déclarés mais non réinjectables, avec la raison (source de média non embarquée). */
  kvNotes: string[];
  trust: MARTrustReport;
}

/** JSON « canonique » : exactement ce que `JSON.stringify` écrirait. Refuse clés en double, espaces ou ordre surprenants (deux lecteurs ne verraient pas la même chose). */
function strictJson(text: string, indent: number | undefined, what: string): unknown {
  let v: unknown;
  try { v = JSON.parse(text); } catch { throw new MARFileError(`Ce fichier a été altéré (${what} illisible).`); }
  if (JSON.stringify(v, null, indent) !== text) throw new MARFileError(`Ce fichier a été altéré (${what} : forme non canonique ou clés en double).`);
  return v;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Lit et vérifie entièrement un `.mar`. Lève `MARFileError` (message clair, destiné à l'utilisateur) au moindre écart. */
export function marReadFile(bytes: Buffer, expectedHeads: Record<string, string> = {}, trust: MARTrustOptions = {}): MARFileContent {
  let zip: Map<string, Buffer>;
  try { zip = zipRead(bytes, { requireSeal: true }); } catch (err) {
    if (err instanceof MARZipError) throw new MARFileError(`Ce fichier a été altéré ou n'est pas un fichier .mar : ${err.message}.`);
    throw err;
  }
  const rawManifest = zip.get('manifest.json');
  if (!rawManifest) throw new MARFileError("Ce n'est pas un fichier .mar de MAR (manifeste absent).");
  const m = strictJson(rawManifest.toString('utf8'), 1, 'manifeste');
  if (!isObj(m) || m.format !== MAR_FILE_FORMAT) throw new MARFileError("Ce n'est pas un fichier .mar de MAR (format inconnu).");
  if (m.version !== MAR_FILE_VERSION && m.version !== MAR_FILE_VERSION_KV) throw new MARFileError(`Version de fichier .mar non prise en charge (${String(m.version)}). Mettez MAR à jour.`);
  const man = m as unknown as MARFileManifest;
  if (!Array.isArray(man.sessions) || !Array.isArray(man.media) || !isObj(man.files) || typeof man.agent !== 'string' || typeof man.exportedAt !== 'string' || typeof man.globalHash !== 'string') throw new MARFileError('Ce fichier a été altéré (manifeste incomplet).');

  const integrity = integrityOf(m);
  if (integrity === MAR_FILE_INTEGRITY_V4) checkManifestV4(m);

  // 1. chaque fichier correspond à son empreinte, aucun fichier n'est en trop ou en moins
  for (const [name, sha] of Object.entries(man.files)) {
    const data = zip.get(name);
    if (!data) throw new MARFileError(`Ce fichier a été altéré (${name} est absent).`);
    if (typeof sha !== 'string' || sha256Hex(data) !== sha) throw new MARFileError(`Ce fichier a été altéré (${name} ne correspond plus à son empreinte).`);
  }
  for (const name of [...zip.keys()].sort(byCodepoint)) if (name !== 'manifest.json' && !Object.hasOwn(man.files, name)) throw new MARFileError(`Ce fichier a été altéré (${name} n'est pas déclaré dans le manifeste).`);
  if (man.kv !== undefined && man.version !== MAR_FILE_VERSION_KV) throw new MARFileError('Ce fichier a été altéré (caches KV dans un fichier de version 2).');
  const expected = integrity === MAR_FILE_INTEGRITY_V4 ? globalHashV4(man) : globalHashOf(man, man.version);
  if (expected !== man.globalHash) throw new MARFileError("Ce fichier a été altéré (l'empreinte globale ne correspond pas).");

  // 2. chaque checkpoint : hash, racine de Merkle, session
  const cps = new Map<string, Collected & { session: string }>();
  const perSession = new Map<string, MARCheckpoint[]>();
  for (const s of man.sessions) {
    if (!isObj(s) || typeof s.id !== 'string' || !SESSION_RE.test(s.id) || !isObj(s.head) || typeof s.head.hash !== 'string') throw new MARFileError('Ce fichier a été altéré (liste de sessions invalide).');
    const raw = zip.get(`checkpoints/${s.id}.jsonl`);
    if (!raw) throw new MARFileError(`Ce fichier a été altéré (les checkpoints de la session ${s.id} sont absents).`);
    const list: MARCheckpoint[] = [];
    let messages = 0;
    for (const line of raw.toString('utf8').split('\n')) {
      if (line === '') continue;
      const rec = strictJson(line, undefined, `ligne de la session ${s.id}`) as { cp?: MARCheckpoint; messages?: unknown };
      if (typeof rec !== 'object' || rec === null) throw new MARFileError(`Ce fichier a été altéré (ligne illisible dans la session ${s.id}).`);
      const cp = rec.cp;
      if (!cp || !Array.isArray(rec.messages) || rec.messages.some((x) => typeof x !== 'string')) throw new MARFileError(`Ce fichier a été altéré (checkpoint mal formé dans la session ${s.id}).`);
      if (!marVerifyCheckpoint(cp)) throw new MARFileError(`Ce fichier a été altéré (hash du checkpoint ${String(cp.hash)} invalide).`);
      if (cp.sessionId !== s.id) throw new MARFileError(`Ce fichier a été altéré (le checkpoint ${cp.hash} n'appartient pas à la session ${s.id}).`);
      if (rootOf(rec.messages as string[]) !== cp.merkleRoot) throw new MARFileError(`Ce fichier a été altéré (le contenu du checkpoint ${cp.hash} ne correspond plus à sa preuve).`);
      if (cps.has(cp.hash)) throw new MARFileError(`Ce fichier a été altéré (checkpoint ${cp.hash} en double).`);
      cps.set(cp.hash, { cp, messages: rec.messages as string[], session: s.id });
      list.push(cp);
      messages += (rec.messages as string[]).length;
    }
    if (list.length !== s.checkpoints || messages !== s.messages) throw new MARFileError(`Ce fichier a été altéré (la session ${s.id} ne contient pas ce que le manifeste annonce).`);
    perSession.set(s.id, list);
  }
  // 3. maillons et têtes
  for (const { cp } of cps.values()) {
    const key = parentKeyOf(cp);
    if (key === null) continue;
    const parent = cps.get(key)?.cp;
    if (!parent) throw new MARFileError(`Ce fichier a été altéré (le parent du checkpoint ${cp.hash} manque).`);
    if (!marVerifyLink(cp, parent)) throw new MARFileError(`Ce fichier a été altéré (maillon invalide au checkpoint ${cp.hash}).`);
  }
  for (const s of man.sessions) {
    const list = perSession.get(s.id)!;
    const head = cps.get(s.head.hash)?.cp;
    if (!head || head.sessionId !== s.id || head.depth !== s.head.depth) throw new MARFileError(`Ce fichier a été altéré (la tête annoncée de la session ${s.id} est invalide).`);
    let n = 0;
    for (let cur: MARCheckpoint | undefined = head; cur && cur.sessionId === s.id; ) { n++; const k = parentKeyOf(cur); cur = k === null ? undefined : cps.get(k)?.cp; }
    if (n !== list.length) throw new MARFileError(`Ce fichier a été altéré (la session ${s.id} n'est pas une chaîne unique).`);
    const want = expectedHeads[s.id];
    if (want !== undefined && want !== s.head.hash) throw new MARFileError(`La session ${s.id} est cohérente, mais sa tête (${s.head.hash}) n'est pas celle que vous attendiez (${want}).`);
  }
  // 4. médias inclus
  const mediaFiles = new Map<string, Buffer>();
  for (const x of man.media) {
    if (!isObj(x) || typeof x.sha256 !== 'string' || !HASH.test(x.sha256) || !Number.isSafeInteger(x.bytes)) throw new MARFileError('Ce fichier a été altéré (liste de médias invalide).');
    if (!x.included) continue;
    const data = zip.get(`media/${x.sha256}`);
    if (!data || sha256Hex(data) !== x.sha256 || data.length !== x.bytes) throw new MARFileError(`Ce fichier a été altéré (le média ${x.sha256} ne correspond plus à son empreinte).`);
    mediaFiles.set(x.sha256, data);
  }
  // 4bis. caches KV (optionnels) : déclarés, intègres, et rattachés à une source scellée dans CE fichier
  const kvFiles = new Map<string, Buffer>();
  const kvNotes: string[] = [];
  if (man.kv !== undefined) {
    if (!Array.isArray(man.kv) || man.kv.length === 0) throw new MARFileError('Ce fichier a été altéré (liste de caches KV invalide).');
    const sourceStatus = kvSourceStatus(man.media, cps.values());
    const used = new Set<string>();
    for (const k of man.kv) {
      if (!isObj(k) || typeof k.embedded !== 'boolean' || !HASH.test(String(k.envelopeSha256)) || !HASH.test(String(k.blobSha256)) || !isObj(k.source) || !HASH.test(String(k.source.sha256)) || !HASH.test(String(k.modelFingerprint)) || !Number.isSafeInteger(k.bytes)) throw new MARFileError('Ce fichier a été altéré (entrée de cache KV invalide).');
      const status = sourceStatus(k.source);
      if (status === 'absent') throw new MARFileError("Ce fichier a été altéré (un cache KV n'a pas de source brute scellée).");
      // Média référencé mais non embarqué : le cache est vérifié comme les autres, mais il n'est jamais réinjecté ici.
      const notEmbedded = status === 'media-not-embedded';
      if (notEmbedded) kvNotes.push(`ce .mar référence un média non embarqué (hash ${k.source.sha256}) : le cache KV qui en dépend n'est pas réinjecté`);
      if (!k.embedded) { if (k.file !== undefined) throw new MARFileError('Ce fichier a été altéré (cache KV : fichier déclaré sans être embarqué).'); continue; }
      const data = typeof k.file === 'string' ? zip.get(k.file) : undefined;
      if (!data || k.file !== `kvcache/${k.envelopeSha256}.kvc` || sha256Hex(data) !== k.envelopeSha256) throw new MARFileError('Ce fichier a été altéré (un cache KV ne correspond plus à son empreinte).');
      let h;
      try { h = marKvPeek(data); } catch (err) { if (err instanceof MARKVError) throw new MARFileError(`Ce fichier a été altéré (cache KV ${k.file} : ${err.message}).`); throw err; }
      if (h.modelFingerprint !== k.modelFingerprint || h.source.sha256 !== k.source.sha256 || h.source.kind !== k.source.kind || h.engine !== k.engine || h.engineVersion !== k.engineVersion || h.tokens !== k.tokens || h.blobSha256 !== k.blobSha256 || h.blobBytes !== k.bytes) throw new MARFileError(`Ce fichier a été altéré (l'index du cache KV ${k.file} ne correspond pas à son en-tête).`);
      used.add(k.file);
      if (!notEmbedded) kvFiles.set(k.envelopeSha256, data);
    }
    for (const name of Object.keys(man.files).sort(byCodepoint)) if (name.startsWith('kvcache/') && !used.has(name)) throw new MARFileError(`Ce fichier a été altéré (${name} n'est pas référencé par le manifeste).`);
  }
  if (new Set(man.sessions.map((s) => s.id)).size !== man.sessions.length) throw new MARFileError('Ce fichier a été altéré (session en double dans le manifeste).');
  // 5. confiance : signature, HMAC, ancre. Le sceau d'octets (SHA-256) est public : il protège d'une corruption, pas d'un faussaire.
  const report = checkTrust(man, trust);
  const content: MARFileContent = { manifest: man, checkpoints: cps, mediaFiles, kvFiles, kvNotes, trust: report };
  if (trust.anchor) {
    try { report.anchor = marCheckAnchor(bytes, content, trust.anchor, trust.strictAnchor === true); }
    catch (err) { if (err instanceof MARFileAnchorError) throw new MARFileError(`Ancre non respectée — ${err.message}.`); throw err; }
  }
  return content;
}

function checkTrust(man: MARFileManifest, t: MARTrustOptions): MARTrustReport {
  const report: MARTrustReport = { signature: 'none', hmac: 'none' };
  const all = [...(man.seal ? [man.seal] : []), ...(Array.isArray(man.cosigns) ? man.cosigns : [])];
  if (man.cosigns !== undefined && (!man.seal || !Array.isArray(man.cosigns) || man.cosigns.length === 0)) throw new MARFileError('Ce fichier a été altéré (cosignatures sans signature principale ou liste invalide).');
  const trustedKeys = new Set([...(t.trustedPublicKey ? [t.trustedPublicKey] : []), ...(t.trustedPublicKeys ?? [])]);
  const seen = new Set<string>();
  report.signers = [];
  for (const sg of all) {
    if (!marVerifyDigestSignature('file-seal', man.globalHash, sg)) throw new MARFileError('Signature invalide : le fichier a été modifié après avoir été signé, ou la signature a été falsifiée.');
    if (seen.has(sg.publicKey)) throw new MARFileError('Ce fichier a été altéré (la même clé signe deux fois : un signataire ne compte qu\'une fois).');
    seen.add(sg.publicKey);
    report.signers.push({ keyId: sg.keyId, publicKey: sg.publicKey, trusted: trustedKeys.has(sg.publicKey), revoked: t.revoked?.has(sg.keyId) === true });
  }
  if (all.length > 0) { report.keyId = all[0].keyId; report.publicKey = all[0].publicKey; }
  const live = report.signers.filter((x) => !x.revoked);
  report.trustedCount = live.filter((x) => x.trusted).length;
  const k = t.threshold ?? 1;
  if (!Number.isSafeInteger(k) || k < 1) throw new MARFileError('seuil de signatures invalide (entier ≥ 1)');
  if (k > 1 && trustedKeys.size === 0) throw new MARFileError('un seuil multi-signature exige des clés publiques de confiance (trustedPublicKey(s)) ; des signatures auto-déclarées ne constituent pas une authentification');
  if (all.length > 0) report.signature = trustedKeys.size > 0 && report.trustedCount >= k ? 'trusted' : 'valid-untrusted';
  if (t.revoked && all.length > 0 && live.length === 0) throw new MARFileError(`Fichier refusé : ${all.length > 1 ? 'toutes ses signatures sont' : 'sa signature est'} d'une clé révoquée (${report.signers.map((x) => x.keyId.slice(0, 16) + '…').join(', ')}). Le fichier n'est pas altéré ; c'est son usage qui est refusé.`);
  if (trustedKeys.size > 0 || t.requireSignature || k > 1) {
    if (all.length === 0) throw new MARFileError("Ce fichier n'est pas signé alors qu'une signature est exigée (chaîne non signée refusée).");
    if (trustedKeys.size > 0 && report.trustedCount < k) {
      const revokedTrusted = report.signers.filter((x) => x.trusted && x.revoked).length;
      if (k === 1 && trustedKeys.size === 1 && !revokedTrusted) throw new MARFileError(`Ce fichier est signé par une autre clé (${all[0].keyId.slice(0, 16)}…) que celle de confiance : refusé.`);
      throw new MARFileError(`Signatures de confiance insuffisantes : ${report.trustedCount} sur ${k} exigées${revokedTrusted ? ` (${revokedTrusted} clé(s) de confiance révoquée(s))` : ''} (${all.length} signature(s) valide(s) au total).`);
    }
    if (trustedKeys.size === 0 && live.length < k) throw new MARFileError(`Signatures insuffisantes : ${live.length} sur ${k} exigées.`);
  }
  if (man.hmac !== undefined) {
    if (t.hmacKey === undefined) report.hmac = 'unchecked';
    else { if (typeof man.hmac !== 'string' || !sameHex(man.hmac, hmacOf(t.hmacKey, man.globalHash))) throw new MARFileError('HMAC invalide : mauvaise clé, ou fichier modifié par quelqu\'un qui n\'a pas la clé.'); report.hmac = 'valid'; }
  } else if (t.hmacKey !== undefined) throw new MARFileError("Ce fichier ne porte pas de HMAC alors qu'une clé HMAC est fournie : refusé.");
  return report;
}

export type MARFileVerdict =
  | { ok: true; sessions: { id: string; head: string; depth: number; messages: number; linked: boolean }[]; messages: number; media: { total: number; included: number }; kv: number; exportedAt: string; agent: string; globalHash: string; trust: MARTrustReport }
  | { ok: false; error: string };

/** Vérifie un `.mar` sans rien importer. Ne lève jamais. */
export function marVerifyFile(bytes: Buffer, expectedHeads?: Record<string, string>, trust?: MARTrustOptions): MARFileVerdict {
  try {
    const { manifest, trust: tr } = marReadFile(bytes, expectedHeads, trust);
    return {
      ok: true, sessions: manifest.sessions.map((s) => ({ id: s.id, head: s.head.hash, depth: s.head.depth, messages: s.messages, linked: s.linked === true })),
      messages: manifest.sessions.reduce((n, s) => n + s.messages, 0), media: { total: manifest.media.length, included: manifest.media.filter((x) => x.included).length }, kv: manifest.kv?.length ?? 0,
      exportedAt: manifest.exportedAt, agent: manifest.agent, globalHash: manifest.globalHash, trust: tr
    };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

// --- import ----------------------------------------------------------------------------------------------------------
export interface MARConflict { session: string; local: { hash: string; depth: number }; file: { hash: string; depth: number } }
export type MARConflictChoice = 'keep' | 'abort';

export interface MARImportOptions {
  store: MARStore;
  /** Où ranger les médias. Sans lui, les médias ne sont ni liés ni extraits (ils sont comptés « manquants »). */
  media?: MARMediaStore;
  /** Dossiers où chercher, par empreinte, des médias déjà présents sur l'appareil. */
  mediaSearchDirs?: readonly string[];
  /** Conflit : 'keep' garde la version locale de la session et ignore celle du fichier ; 'abort' n'importe rien. Défaut : 'abort'. */
  onConflict?: MARConflictChoice | ((c: MARConflict) => MARConflictChoice | Promise<MARConflictChoice>);
  /** Ne rien écrire : renvoie ce qui se passerait. */
  dryRun?: boolean;
  expectedHeads?: Record<string, string>;
  /** Signature, HMAC, ancre exigés (voir `MARTrustOptions`). Un fichier qui ne les respecte pas n'est pas importé. */
  trust?: MARTrustOptions;
  /** Où ranger les caches KV du fichier. Sans lui, ils sont ignorés (la source brute suffit : le modèle recalculera). */
  kv?: MARKVStore;
}
export type MARSessionImportStatus = 'added' | 'extended' | 'unchanged' | 'local-ahead' | 'conflict-kept' | 'linked-added';
export interface MARImportReport {
  ok: true;
  sessions: { id: string; status: MARSessionImportStatus; checkpointsAdded: number; messagesAdded: number }[];
  /** Sessions entièrement nouvelles ou prolongées. */
  imported: number;
  messagesAdded: number;
  conflicts: MARConflict[];
  media: { linked: number; extracted: number; missing: MARMediaRef[] };
  /** Caches KV du fichier et nombre rangés sur cet appareil. */
  kv: { inFile: number; stored: number; notes: string[] };
  dryRun: boolean;
}

export async function marImportFile(bytes: Buffer, options: MARImportOptions): Promise<MARImportReport> {
  const { manifest, checkpoints, mediaFiles, kvFiles, kvNotes } = marReadFile(bytes, options.expectedHeads, options.trust); // rien n'est écrit avant que TOUT soit vérifié
  const store = options.store;
  const chain = (head: MARCheckpoint | undefined): Set<string> => {
    const s = new Set<string>();
    for (let cur = head; cur && !s.has(cur.hash); ) { s.add(cur.hash); const k = parentKeyOf(cur); cur = k === null ? undefined : store.lookup(k); }
    return s;
  };
  const fileChain = (hash: string): Set<string> => {
    const s = new Set<string>();
    for (let cur = checkpoints.get(hash)?.cp; cur && !s.has(cur.hash); ) { s.add(cur.hash); const k = parentKeyOf(cur); cur = k === null ? undefined : checkpoints.get(k)?.cp; }
    return s;
  };

  const status = new Map<string, MARSessionImportStatus>();
  const conflicts: MARConflict[] = [];
  const skipped = new Set<string>();
  const addedHere: string[] = [];
  for (const s of manifest.sessions) {
    const local = store.headOf(s.id);
    if (!local) {
      // Session absente d'ici : seule une collision de casse (avec le store ou avec une autre session du fichier) est refusée.
      // Le nom d'un fichier écrit par une version antérieure est gardé tel quel.
      try { assertNewSession(s.id, [...store.tabs(), ...addedHere], { requireLowercase: false }); } catch (err) {
        throw new MARFileError(`Import annulé : ${(err as Error).message}`);
      }
      addedHere.push(s.id);
      status.set(s.id, s.linked ? 'linked-added' : 'added'); continue;
    }
    if (local.hash === s.head.hash) { status.set(s.id, 'unchanged'); continue; }
    if (fileChain(s.head.hash).has(local.hash)) { status.set(s.id, 'extended'); continue; }
    if (chain(local).has(s.head.hash)) { status.set(s.id, 'local-ahead'); continue; }
    conflicts.push({ session: s.id, local: { hash: local.hash, depth: local.depth }, file: { hash: s.head.hash, depth: s.head.depth } });
  }
  for (const c of conflicts) {
    const choice = typeof options.onConflict === 'function' ? await options.onConflict(c) : options.onConflict ?? 'abort';
    if (choice === 'abort') throw new MARFileError(`Import annulé : la session ${c.session} existe déjà ici avec un historique différent (aucune donnée n'a été modifiée).`);
    skipped.add(c.session); status.set(c.session, 'conflict-kept');
  }
  // plan : checkpoints à ajouter, parents d'abord
  const plan: Collected[] = [];
  const planned = new Set<string>();
  const visit = (hash: string): void => {
    if (planned.has(hash) || store.lookup(hash)) return;
    const c = checkpoints.get(hash)!;
    const k = parentKeyOf(c.cp);
    if (k !== null) visit(k);
    planned.add(hash); plan.push(c);
  };
  for (const s of manifest.sessions) if (!skipped.has(s.id)) visit(s.head.hash);
  for (const c of plan) { // un parent ignoré (conflit) ne peut pas être remplacé : on le dit plutôt que d'écrire un fragment
    const k = parentKeyOf(c.cp);
    if (k !== null && !store.lookup(k) && !planned.has(k)) throw new MARFileError(`Import annulé : la session ${c.cp.sessionId} dépend d'une session en conflit (aucune donnée n'a été modifiée).`);
  }
  if (!options.dryRun) for (const c of plan) store.onSeal(c.cp, c.messages);

  // médias : appareil d'abord, puis le fichier
  let linked = 0, extracted = 0;
  const missing: MARMediaRef[] = [];
  const wanted = manifest.media.map(({ included: _i, ...r }) => r);
  const onDevice = options.mediaSearchDirs?.length ? marFindMedia(options.mediaSearchDirs, wanted.filter((w) => !options.media?.has(w.sha256))) : new Map<string, string>();
  for (const ref of wanted) {
    if (options.media?.has(ref.sha256)) { linked++; continue; }
    const found = onDevice.get(ref.sha256);
    if (found && options.media) { if (!options.dryRun) options.media.put(fs.readFileSync(found), ref); linked++; continue; }
    const inside = mediaFiles.get(ref.sha256);
    if (inside && options.media) { if (!options.dryRun) options.media.put(inside, ref); extracted++; continue; }
    missing.push(ref);
  }

  let kvStored = 0;
  if (options.kv && !options.dryRun) for (const b of kvFiles.values()) { options.kv.put(b); kvStored++; }

  const added = new Map<string, { cps: number; msgs: number }>();
  for (const c of plan) { const a = added.get(c.cp.sessionId) ?? { cps: 0, msgs: 0 }; a.cps++; a.msgs += c.messages.length; added.set(c.cp.sessionId, a); }
  const sessions = manifest.sessions.map((s) => ({ id: s.id, status: status.get(s.id)!, checkpointsAdded: added.get(s.id)?.cps ?? 0, messagesAdded: added.get(s.id)?.msgs ?? 0 }));
  return {
    ok: true, sessions, imported: sessions.filter((s) => s.status === 'added' || s.status === 'extended').length,
    messagesAdded: sessions.reduce((n, s) => n + s.messagesAdded, 0), conflicts, media: { linked, extracted, missing }, kv: { inFile: kvFiles.size, stored: kvStored, notes: kvNotes }, dryRun: options.dryRun === true
  };
}

/** Écrit un `.mar` sur le disque (écriture atomique : fichier temporaire puis renommage). */
export function marWriteFile(file: string, bytes: Buffer): void {
  const target = path.resolve(file);
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${target}.${crypto.randomBytes(16).toString('hex')}.tmp`;
  let fd: number | undefined;
  let created = false;
  try {
    // Un .mar contient potentiellement tout l'historique privé : création exclusive et mode privé.
    fd = fs.openSync(tmp, 'wx', 0o600);
    created = true;
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, target);
    created = false;
    // Le renommage doit lui aussi être durable sous POSIX. Windows ne permet pas
    // d'ouvrir/synchroniser un répertoire de cette manière : garantie explicitement absente.
    if (process.platform !== 'win32') {
      const dfd = fs.openSync(dir, 'r');
      try {
        try { fs.fsyncSync(dfd); } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code !== 'EINVAL' && code !== 'ENOTSUP') throw err;
        }
      } finally { fs.closeSync(dfd); }
    }
  } catch (err) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* fermeture best effort */ } }
    if (created) { try { fs.unlinkSync(tmp); } catch { /* nettoyage best effort */ } }
    throw err;
  }
}
