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

export const MAR_FILE_FORMAT = 'MAR-FILE';
export const MAR_FILE_VERSION = 2;
const SESSION_RE = /^[A-Za-z0-9_-]{1,64}$/;
const HASH = /^[0-9a-f]{64}$/;

export class MARFileError extends Error {
  constructor(message: string) { super(message); this.name = 'MARFileError'; }
}

export interface MARFileSession { id: string; head: { hash: string; depth: number }; checkpoints: number; messages: number; /** Ancêtre d'une autre session exportée, inclus pour que la chaîne se vérifie. */ linked?: true }
export interface MARFileMedia extends MARMediaRef { included: boolean }
export interface MARFileManifest {
  format: typeof MAR_FILE_FORMAT; version: number; exportedAt: string; agent: string;
  sessions: MARFileSession[]; media: MARFileMedia[];
  /** SHA-256 de chaque fichier de l'archive (hors manifeste). */
  files: Record<string, string>;
  /** SHA-256 de l'ensemble : fichiers, têtes, médias. */
  globalHash: string;
}

const globalHashOf = (m: Pick<MARFileManifest, 'files' | 'sessions' | 'media' | 'agent' | 'exportedAt'>): string =>
  sha256Hex(Buffer.from(JSON.stringify([MAR_FILE_FORMAT, MAR_FILE_VERSION, m.agent, m.exportedAt, Object.entries(m.files).sort(([a], [b]) => (a < b ? -1 : 1)), m.sessions.map((s) => [s.id, s.head.hash, s.checkpoints, s.messages]), m.media.map((x) => [x.sha256, x.bytes, x.included])]), 'utf8'));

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
  const partial = { agent, exportedAt: now.toISOString(), files, sessions, media };
  const manifest: MARFileManifest = { format: MAR_FILE_FORMAT, version: MAR_FILE_VERSION, exportedAt: partial.exportedAt, agent, sessions, media, files, globalHash: globalHashOf(partial) };
  const bytes = zipWrite([{ name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 1), 'utf8') }, ...entries]);
  return { bytes, manifest, defaultName: `${agent}-${now.toISOString().slice(0, 10)}.mar`, scan, mediaIncluded, mediaUnavailable };
}

// --- lecture et vérification -----------------------------------------------------------------------------------------
export interface MARFileContent {
  manifest: MARFileManifest;
  /** Tous les checkpoints du fichier, par hash. */
  checkpoints: Map<string, Collected & { session: string }>;
  /** Fichiers médias inclus, par empreinte. */
  mediaFiles: Map<string, Buffer>;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Lit et vérifie entièrement un `.mar`. Lève `MARFileError` (message clair, destiné à l'utilisateur) au moindre écart. */
export function marReadFile(bytes: Buffer, expectedHeads: Record<string, string> = {}): MARFileContent {
  let zip: Map<string, Buffer>;
  try { zip = zipRead(bytes, { requireSeal: true }); } catch (err) {
    if (err instanceof MARZipError) throw new MARFileError(`Ce fichier a été altéré ou n'est pas un fichier .mar : ${err.message}.`);
    throw err;
  }
  const rawManifest = zip.get('manifest.json');
  if (!rawManifest) throw new MARFileError("Ce n'est pas un fichier .mar de MAR (manifeste absent).");
  let m: unknown;
  try { m = JSON.parse(rawManifest.toString('utf8')); } catch { throw new MARFileError('Ce fichier a été altéré (manifeste illisible).'); }
  if (!isObj(m) || m.format !== MAR_FILE_FORMAT) throw new MARFileError("Ce n'est pas un fichier .mar de MAR (format inconnu).");
  if (m.version !== MAR_FILE_VERSION) throw new MARFileError(`Version de fichier .mar non prise en charge (${String(m.version)}). Mettez MAR à jour.`);
  const man = m as unknown as MARFileManifest;
  if (!Array.isArray(man.sessions) || !Array.isArray(man.media) || !isObj(man.files) || typeof man.agent !== 'string' || typeof man.exportedAt !== 'string' || typeof man.globalHash !== 'string') throw new MARFileError('Ce fichier a été altéré (manifeste incomplet).');

  // 1. chaque fichier correspond à son empreinte, aucun fichier n'est en trop ou en moins
  for (const [name, sha] of Object.entries(man.files)) {
    const data = zip.get(name);
    if (!data) throw new MARFileError(`Ce fichier a été altéré (${name} est absent).`);
    if (typeof sha !== 'string' || sha256Hex(data) !== sha) throw new MARFileError(`Ce fichier a été altéré (${name} ne correspond plus à son empreinte).`);
  }
  for (const name of zip.keys()) if (name !== 'manifest.json' && !(name in man.files)) throw new MARFileError(`Ce fichier a été altéré (${name} n'est pas déclaré dans le manifeste).`);
  if (globalHashOf(man) !== man.globalHash) throw new MARFileError("Ce fichier a été altéré (l'empreinte globale ne correspond pas).");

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
      let rec: { cp?: MARCheckpoint; messages?: unknown };
      try { rec = JSON.parse(line); } catch { throw new MARFileError(`Ce fichier a été altéré (ligne illisible dans la session ${s.id}).`); }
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
  return { manifest: man, checkpoints: cps, mediaFiles };
}

export type MARFileVerdict =
  | { ok: true; sessions: { id: string; head: string; depth: number; messages: number; linked: boolean }[]; messages: number; media: { total: number; included: number }; exportedAt: string; agent: string; globalHash: string }
  | { ok: false; error: string };

/** Vérifie un `.mar` sans rien importer. Ne lève jamais. */
export function marVerifyFile(bytes: Buffer, expectedHeads?: Record<string, string>): MARFileVerdict {
  try {
    const { manifest } = marReadFile(bytes, expectedHeads);
    return {
      ok: true, sessions: manifest.sessions.map((s) => ({ id: s.id, head: s.head.hash, depth: s.head.depth, messages: s.messages, linked: s.linked === true })),
      messages: manifest.sessions.reduce((n, s) => n + s.messages, 0), media: { total: manifest.media.length, included: manifest.media.filter((x) => x.included).length },
      exportedAt: manifest.exportedAt, agent: manifest.agent, globalHash: manifest.globalHash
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
  dryRun: boolean;
}

export async function marImportFile(bytes: Buffer, options: MARImportOptions): Promise<MARImportReport> {
  const { manifest, checkpoints, mediaFiles } = marReadFile(bytes, options.expectedHeads); // rien n'est écrit avant que TOUT soit vérifié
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
  for (const s of manifest.sessions) {
    const local = store.headOf(s.id);
    if (!local) { status.set(s.id, s.linked ? 'linked-added' : 'added'); continue; }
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

  const added = new Map<string, { cps: number; msgs: number }>();
  for (const c of plan) { const a = added.get(c.cp.sessionId) ?? { cps: 0, msgs: 0 }; a.cps++; a.msgs += c.messages.length; added.set(c.cp.sessionId, a); }
  const sessions = manifest.sessions.map((s) => ({ id: s.id, status: status.get(s.id)!, checkpointsAdded: added.get(s.id)?.cps ?? 0, messagesAdded: added.get(s.id)?.msgs ?? 0 }));
  return {
    ok: true, sessions, imported: sessions.filter((s) => s.status === 'added' || s.status === 'extended').length,
    messagesAdded: sessions.reduce((n, s) => n + s.messagesAdded, 0), conflicts, media: { linked, extracted, missing }, dryRun: options.dryRun === true
  };
}

/** Écrit un `.mar` sur le disque (écriture atomique : fichier temporaire puis renommage). */
export function marWriteFile(file: string, bytes: Buffer): void {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, bytes);
  fs.renameSync(tmp, file);
}
