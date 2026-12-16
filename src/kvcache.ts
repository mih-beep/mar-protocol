/**
 * Scellement du cache KV (MAR v3).
 *
 * Le cache KV est l'état interne qu'un moteur a construit en lisant une source (le prefill). MAR n'invente PAS de format de tenseurs :
 * il emballe les octets produits par le moteur (llama.cpp : `llama_state_seq_save_file`) dans une ENVELOPPE qui porte
 * le sceau (SHA-256 des octets), l'empreinte du modèle, la référence de la source et la version du moteur.
 * MAR ne lit jamais l'intérieur du blob : seul le moteur sait le recharger, et il peut le refuser (le calcul reprend alors depuis la source).
 *
 * Règles :
 *  - la source brute scellée reste la seule vérité ; le cache est OPTIONNEL et ne bloque jamais la lecture ni la vérification d'un `.mar` ;
 *  - le cache n'est réinjecté que si TOUT est identique : poids du modèle, template de chat, préfixe exact (system prompt), source,
 *    version du moteur. Sinon il est ignoré SANS erreur et le moteur recalcule depuis la source ;
 *  - le SHA-256 prouve l'intégrité des octets stockés. Il ne prouve PAS qu'un recalcul redonnerait les mêmes octets (voir docs/KVCACHE.md).
 *
 * Enveloppe `.kvc` (« MAR-KV » version 3 ; la version 2 reste lisible mais n'est jamais réinjectée), schéma complet dans docs/KVCACHE.md :
 *   0   8 octets   magie « MARKV\0\0\x03 » (\x02 pour la version 2)
 *   8   4 octets   longueur H de l'en-tête (entier non signé, gros-boutiste)
 *   12  H octets   en-tête JSON canonique (clés triées), UTF-8
 *   ..  N octets   blob du moteur, tel quel (ou gzip si `compression` = « gzip »)
 *   fin 32 octets  SHA-256 de tout ce qui précède
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { marCanon } from './turnlog.js';

export const MAR_KV_FORMAT = 'MAR-KV';
/** Version émise. La version 2 reste lisible, mais elle ne porte pas la configuration d'exécution : elle n'est jamais réinjectée. */
export const MAR_KV_VERSION = 3;
const MAGIC_V2 = Buffer.from([0x4d, 0x41, 0x52, 0x4b, 0x56, 0x00, 0x00, 0x02]);
const MAGIC = Buffer.from([0x4d, 0x41, 0x52, 0x4b, 0x56, 0x00, 0x00, 0x03]);
const MAX_HEADER = 1 << 20;
/** Plafond par défaut du blob décompressé (anti bombe de décompression). */
export const MAR_KV_MAX_BYTES = 4 * 1024 ** 3;
/** Au-delà, l'embarquement des octets dans un `.mar` déclenche une alerte. */
export const MAR_KV_WARN_BYTES = 500 * 1024 ** 2;
const HASH = /^[0-9a-f]{64}$/;

export class MARKVError extends Error {
  constructor(message: string) { super(message); this.name = 'MARKVError'; }
}

const sha = (b: Uint8Array | string): string => crypto.createHash('sha256').update(b).digest('hex');

/** SHA-256 d'un gros fichier (GGUF) en flux : ne charge pas le fichier en mémoire. */
export function marSha256File(file: string): string {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0; ) h.update(buf.subarray(0, n));
  } finally { fs.closeSync(fd); }
  return h.digest('hex');
}

// --- empreinte du modèle ---------------------------------------------------------------------------------------------
export interface MARModelInfo {
  /** SHA-256 du fichier de poids (GGUF). OBLIGATOIRE : le nom et la quantification ne suffisent pas à identifier des poids. */
  weightsSha256: string;
  /** Template de chat (texte Jinja du GGUF ou du serveur), ou directement son SHA-256. Un des deux est obligatoire. */
  chatTemplate?: string;
  chatTemplateSha256?: string;
  /** Préfixe exact envoyé avant le contenu : system prompt, ou texte rendu par le template. Chaîne vide admise (aucun préfixe). */
  prefix: string;
}

export interface MARModelDescriptor { weightsSha256: string; chatTemplateSha256: string; prefixSha256: string }

export function marModelDescriptor(info: MARModelInfo): MARModelDescriptor {
  const w = String(info?.weightsSha256 ?? '').toLowerCase();
  if (!HASH.test(w)) throw new MARKVError('empreinte de modèle : `weightsSha256` (SHA-256 du fichier GGUF) est obligatoire — le nom et la quantification ne suffisent pas');
  let t = info.chatTemplateSha256?.toLowerCase();
  if (t === undefined) {
    if (typeof info.chatTemplate !== 'string') throw new MARKVError('empreinte de modèle : `chatTemplate` ou `chatTemplateSha256` est obligatoire');
    t = sha(info.chatTemplate);
  } else if (!HASH.test(t)) throw new MARKVError('empreinte de modèle : `chatTemplateSha256` invalide');
  if (typeof info.prefix !== 'string') throw new MARKVError('empreinte de modèle : `prefix` (system prompt / préfixe rendu) est obligatoire, même vide');
  return { weightsSha256: w, chatTemplateSha256: t, prefixSha256: sha(info.prefix) };
}

/** Empreinte canonique : SHA-256 de (poids, template, préfixe). Deux caches ne sont interchangeables que si cette valeur est identique. */
export function computeModelFingerprint(info: MARModelInfo): string {
  return sha('MAR/3:model:' + marCanon(marModelDescriptor(info)));
}

// --- configuration d'exécution ---------------------------------------------------------------------------------------
/**
 * Ce qui change les octets qu'un moteur produit pour un même texte : longueur de contexte effective, mise à l'échelle RoPE,
 * adaptateurs LoRA actifs, format et précision du KV, options runtime. Deux configurations différentes ⇒ pas de réinjection.
 * Chaque adaptateur fournit la sienne (`MARKVEngine.runtimeConfig`).
 */
export interface MARRuntimeConfig {
  /** Longueur de contexte effective, en tokens. */
  contextLength: number;
  /** Mise à l'échelle RoPE (type et facteur), « none » si aucune. */
  ropeScaling: string;
  /** Adaptateurs LoRA actifs : identifiant et SHA-256 du fichier, et échelle appliquée. */
  loras: { id: string; sha256: string; scale: number }[];
  /** Format et précision du cache KV, par exemple « f16/f16 ». */
  kvFormat: string;
  /** Autres options qui changent les octets produits (flash attention, taille de lot…). */
  options: Record<string, string | number | boolean | null>;
}

/** Empreinte canonique de la configuration d'exécution. Lève si elle est incomplète : un cache ne se scelle pas sans elle. */
export function computeRuntimeFingerprint(cfg: MARRuntimeConfig): string {
  if (!isObj(cfg)) throw new MARKVError("configuration d'exécution obligatoire");
  if (!Number.isSafeInteger(cfg.contextLength) || cfg.contextLength <= 0) throw new MARKVError("configuration d'exécution : longueur de contexte invalide");
  if (typeof cfg.ropeScaling !== 'string' || !cfg.ropeScaling) throw new MARKVError("configuration d'exécution : `ropeScaling` obligatoire (« none » si aucune)");
  if (typeof cfg.kvFormat !== 'string' || !cfg.kvFormat) throw new MARKVError("configuration d'exécution : `kvFormat` obligatoire");
  if (!Array.isArray(cfg.loras)) throw new MARKVError("configuration d'exécution : `loras` doit être une liste (vide si aucun)");
  const loras = cfg.loras.map((l) => {
    if (!isObj(l) || typeof l.id !== 'string' || !l.id || !isHash(l.sha256) || typeof l.scale !== 'number' || !Number.isFinite(l.scale)) throw new MARKVError('configuration d\'exécution : adaptateur LoRA invalide (identifiant, SHA-256 et échelle requis)');
    return { id: l.id, sha256: l.sha256, scale: l.scale };
  }).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (new Set(loras.map((l) => l.id)).size !== loras.length) throw new MARKVError('configuration d\'exécution : adaptateur LoRA en double');
  if (!isObj(cfg.options)) throw new MARKVError("configuration d'exécution : `options` doit être un objet (vide si aucune)");
  for (const v of Object.values(cfg.options)) if (!(v === null || typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)))) throw new MARKVError("configuration d'exécution : option de valeur non scalaire");
  return sha('MAR/3:runtime:' + marCanon({ contextLength: cfg.contextLength, ropeScaling: cfg.ropeScaling, loras, kvFormat: cfg.kvFormat, options: cfg.options }));
}

/** Parties qui diffèrent entre deux descriptions (pour dire POURQUOI un cache est ignoré). */
export function marModelDiff(a: MARModelInfo, b: MARModelInfo): ('weights' | 'chatTemplate' | 'prefix')[] {
  const x = marModelDescriptor(a), y = marModelDescriptor(b);
  const out: ('weights' | 'chatTemplate' | 'prefix')[] = [];
  if (x.weightsSha256 !== y.weightsSha256) out.push('weights');
  if (x.chatTemplateSha256 !== y.chatTemplateSha256) out.push('chatTemplate');
  if (x.prefixSha256 !== y.prefixSha256) out.push('prefix');
  return out;
}

// --- enveloppe -------------------------------------------------------------------------------------------------------
export interface MARKVSource { kind: 'media' | 'text'; /** SHA-256 du média, ou du fichier/texte scellé. */ sha256: string }
export interface MARKVHeader {
  format: typeof MAR_KV_FORMAT; version: number;
  engine: string;
  /** Identifiant de version du moteur. Comparé par égalité stricte : le format d'état de llama.cpp n'est pas stable d'une version à l'autre. */
  engineVersion: string;
  modelFingerprint: string;
  descriptor: MARModelDescriptor;
  source: MARKVSource;
  tokens: number;
  compression: 'none' | 'gzip';
  blobBytes: number;
  blobSha256: string;
  /** Empreinte de la configuration d'exécution (version 3). Absente en version 2 : un cache v2 n'est jamais réinjecté. */
  runtimeFingerprint?: string;
}
export interface MARKVCache { header: MARKVHeader; blob: Buffer }
export interface MARKVState { engine: string; engineVersion: string; tokens: number; blob: Uint8Array }

export function marKvEncode(input: { model: MARModelInfo; runtime: MARRuntimeConfig; source: MARKVSource; state: MARKVState; compress?: boolean }): Buffer {
  const { state } = input;
  if (!HASH.test(input.source.sha256) || (input.source.kind !== 'media' && input.source.kind !== 'text')) throw new MARKVError('source du cache invalide');
  if (!Number.isSafeInteger(state.tokens) || state.tokens < 0) throw new MARKVError('nombre de tokens invalide');
  if (!state.engine || !state.engineVersion) throw new MARKVError('moteur et version du moteur obligatoires');
  if (state.blob.length === 0) throw new MARKVError('état du moteur vide');
  const descriptor = marModelDescriptor(input.model);
  const blob = Buffer.from(state.blob.buffer, state.blob.byteOffset, state.blob.byteLength);
  const compression = input.compress ? 'gzip' : 'none';
  const header: MARKVHeader = { format: MAR_KV_FORMAT, version: MAR_KV_VERSION, engine: state.engine, engineVersion: state.engineVersion, modelFingerprint: computeModelFingerprint(input.model), runtimeFingerprint: computeRuntimeFingerprint(input.runtime), descriptor, source: { kind: input.source.kind, sha256: input.source.sha256 }, tokens: state.tokens, compression, blobBytes: blob.length, blobSha256: sha(blob) };
  const h = Buffer.from(marCanon(header), 'utf8');
  const len = Buffer.alloc(4); len.writeUInt32BE(h.length);
  const body = Buffer.concat([MAGIC, len, h, compression === 'gzip' ? zlib.gzipSync(blob) : blob]);
  return Buffer.concat([body, crypto.createHash('sha256').update(body).digest()]);
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isHash = (v: unknown): v is string => typeof v === 'string' && HASH.test(v);

function parse(bytes: Buffer): { header: MARKVHeader; start: number; end: number } {
  // La magie porte la version : 2 (lecture seule, sans configuration d'exécution) ou 3 (émise).
  const magicVersion = bytes.length >= MAGIC.length + 4 + 32 && bytes.subarray(0, 7).equals(MAGIC.subarray(0, 7)) ? bytes[7] : undefined;
  if (magicVersion !== 2 && magicVersion !== 3) throw new MARKVError("Ce n'est pas un cache KV de MAR (magie absente) ou son format est d'une autre version.");
  const body = bytes.subarray(0, bytes.length - 32);
  if (!crypto.timingSafeEqual(crypto.createHash('sha256').update(body).digest(), bytes.subarray(bytes.length - 32))) throw new MARKVError('Cache KV altéré (somme de contrôle finale invalide).');
  const hl = bytes.readUInt32BE(8);
  if (hl === 0 || hl > MAX_HEADER || 12 + hl > body.length) throw new MARKVError("Cache KV altéré (longueur d'en-tête invalide).");
  const text = bytes.subarray(12, 12 + hl).toString('utf8');
  let h: unknown;
  try { h = JSON.parse(text); } catch { throw new MARKVError('Cache KV altéré (en-tête illisible).'); }
  if (marCanon(h) !== text) throw new MARKVError('Cache KV altéré (en-tête non canonique).');
  const bad = (what: string): never => { throw new MARKVError(`Cache KV altéré (${what}).`); };
  if (!isObj(h) || h.format !== MAR_KV_FORMAT || h.version !== magicVersion) return bad('format ou version');
  if (typeof h.engine !== 'string' || !h.engine || typeof h.engineVersion !== 'string' || !h.engineVersion) bad('moteur');
  if (!isHash(h.modelFingerprint)) bad('empreinte du modèle');
  const d = h.descriptor;
  if (!isObj(d) || !isHash(d.weightsSha256) || !isHash(d.chatTemplateSha256) || !isHash(d.prefixSha256)) bad('description du modèle');
  if (h.modelFingerprint !== sha('MAR/3:model:' + marCanon(d))) bad("l'empreinte ne correspond pas à la description du modèle");
  if (magicVersion === 3 && !isHash(h.runtimeFingerprint)) bad("configuration d'exécution");
  if (!isObj(h.source) || (h.source.kind !== 'media' && h.source.kind !== 'text') || !isHash(h.source.sha256)) bad('source');
  if (!Number.isSafeInteger(h.tokens) || (h.tokens as number) < 0) bad('tokens');
  if (h.compression !== 'none' && h.compression !== 'gzip') bad('compression');
  if (!Number.isSafeInteger(h.blobBytes) || (h.blobBytes as number) <= 0 || !isHash(h.blobSha256)) bad('blob');
  return { header: h as unknown as MARKVHeader, start: 12 + hl, end: bytes.length - 32 };
}

/**
 * En-tête seul. La somme finale couvre TOUTE l'enveloppe (import). Le blob n'est ni décompressé ni haché ici :
 * c'est `marKvDecode`, à l'injection, qui vérifie son SHA-256 et sa taille.
 */
export function marKvPeek(bytes: Buffer): MARKVHeader { return parse(bytes).header; }

/** Décode et vérifie : somme finale, en-tête, décompression bornée, SHA-256 du blob. Lève `MARKVError` au moindre écart. */
export function marKvDecode(bytes: Buffer, options: { maxBytes?: number } = {}): MARKVCache {
  const { header, start, end } = parse(bytes);
  const max = options.maxBytes ?? MAR_KV_MAX_BYTES;
  if (header.blobBytes > max) throw new MARKVError(`Cache KV refusé : ${header.blobBytes} octets dépassent la limite (${max}).`);
  const stored = bytes.subarray(start, end);
  let blob: Buffer;
  if (header.compression === 'gzip') {
    try { blob = zlib.gunzipSync(stored, { maxOutputLength: header.blobBytes }); } catch { throw new MARKVError('Cache KV altéré (blob illisible ou plus grand que déclaré).'); }
  } else blob = Buffer.from(stored);
  if (blob.length !== header.blobBytes || sha(blob) !== header.blobSha256) throw new MARKVError('Cache KV altéré (le blob ne correspond plus à son empreinte).');
  return { header, blob };
}

// --- décision de réutilisation ---------------------------------------------------------------------------------------
export type MARKVIgnoreReason = 'absent' | 'corrupt' | 'model' | 'chat-template' | 'prefix' | 'source' | 'engine' | 'runtime';
export type MARKVDecision = { use: true; cache: MARKVCache } | { use: false; reason: MARKVIgnoreReason; detail: string };
export interface MARKVActive { model: MARModelInfo; source: MARKVSource; engine: string; engineVersion: string; /** Empreinte de la configuration d'exécution active (`computeRuntimeFingerprint`). */ runtimeFingerprint: string }

/**
 * Faut-il réinjecter ce cache ? Oui seulement si tout est identique : poids, template, préfixe, source, moteur ET version du moteur.
 * Sinon il est ignoré (jamais d'exception) et l'appelant recalcule depuis la source brute.
 */
export function marKvDecide(bytes: Buffer | undefined, active: MARKVActive): MARKVDecision {
  if (!bytes) return { use: false, reason: 'absent', detail: 'aucun cache KV pour cette source' };
  try {
    const h = marKvPeek(bytes);
    const d = marModelDescriptor(active.model);
    if (h.descriptor.weightsSha256 !== d.weightsSha256) return { use: false, reason: 'model', detail: 'les poids du modèle actif ne sont pas ceux qui ont produit le cache' };
    if (h.descriptor.chatTemplateSha256 !== d.chatTemplateSha256) return { use: false, reason: 'chat-template', detail: 'le template de chat a changé' };
    if (h.descriptor.prefixSha256 !== d.prefixSha256) return { use: false, reason: 'prefix', detail: 'le préfixe (system prompt) a changé : le KV est indexé sur les tokens exacts' };
    if (h.source.kind !== active.source.kind || h.source.sha256 !== active.source.sha256) return { use: false, reason: 'source', detail: 'le cache ne correspond pas à cette source' };
    if (h.engine !== active.engine || h.engineVersion !== active.engineVersion) return { use: false, reason: 'engine', detail: `cache produit par ${h.engine} ${h.engineVersion}, moteur actif ${active.engine} ${active.engineVersion}` };
    if (h.version !== MAR_KV_VERSION) return { use: false, reason: 'runtime', detail: "enveloppe version 2 : la configuration d'exécution qui l'a produite n'est pas enregistrée, elle n'est jamais réinjectée" };
    if (h.runtimeFingerprint !== active.runtimeFingerprint) return { use: false, reason: 'runtime', detail: "configuration d'exécution différente (contexte, RoPE, LoRA, format KV ou options)" };
    return { use: true, cache: marKvDecode(bytes) };
  } catch (err) {
    if (err instanceof MARKVError) return { use: false, reason: 'corrupt', detail: err.message };
    throw err;
  }
}

// --- moteur ----------------------------------------------------------------------------------------------------------
export type MARKVSourceInput = { kind: 'text'; text: string } | { kind: 'media'; data: Uint8Array; mime?: string };

/** Ce que MAR attend d'un moteur. llama.cpp : `llama_state_seq_save_file` / `llama_state_seq_load_file` (ou les slots de llama-server). */
export interface MARKVEngine {
  readonly engine: string;
  /** Version du moteur (par exemple le build de llama.cpp). Comparée par égalité stricte à celle du cache. */
  engineVersion(): string | Promise<string>;
  /** Modèle actif (poids, template, préfixe) : voir `marSha256File` pour le GGUF. */
  modelInfo(): MARModelInfo | Promise<MARModelInfo>;
  /** Fait lire la source au moteur puis renvoie l'état sauvegardé (octets du moteur, tels quels). */
  prefill(source: MARKVSourceInput): Promise<MARKVState>;
  /** Recharge un état déjà vérifié. Doit lever une exception s'il ne peut pas le relire. */
  loadState(state: MARKVState): Promise<void>;
  /** Configuration d'exécution actuelle (voir `MARRuntimeConfig`). Toute différence avec celle du cache l'invalide. */
  runtimeConfig(): MARRuntimeConfig | Promise<MARRuntimeConfig>;
  /**
   * Remet le moteur dans un état vide et connu. Appelée dès qu'un `loadState` a commencé puis échoué : MAR ne suppose rien
   * de ce qu'un échec a laissé. Doit lever si la remise à zéro échoue.
   */
  resetState(): Promise<void>;
}

export const marKvSourceOf = (s: MARKVSourceInput): MARKVSource => (s.kind === 'text' ? { kind: 'text', sha256: sha(Buffer.from(s.text, 'utf8')) } : { kind: 'media', sha256: sha(s.data) });

/** Capture : fait lire la source au moteur et scelle l'état obtenu. Compression désactivée par défaut (le flottant se compresse mal : voir docs). */
export async function marKvCapture(engine: MARKVEngine, source: MARKVSourceInput, options: { compress?: boolean } = {}): Promise<{ bytes: Buffer; header: MARKVHeader }> {
  const model = await engine.modelInfo();
  const runtime = await engine.runtimeConfig();
  const state = await engine.prefill(source);
  const bytes = marKvEncode({ model, runtime, source: marKvSourceOf(source), state: { ...state, engine: state.engine || engine.engine, engineVersion: state.engineVersion || (await engine.engineVersion()) }, compress: options.compress });
  return { bytes, header: marKvPeek(bytes) };
}

export interface MARKVResume { used: boolean; reason?: string; /** Tokens de la source dont le prefill est évité (0 si le cache n'est pas utilisé). */ tokensSkipped: number }

/** Reprise : réinjecte si tout correspond ; sinon (ou si `loadState` échoue) renvoie `used: false` SANS lever : l'appelant recalcule. */
export async function marKvResume(engine: MARKVEngine, bytes: Buffer | undefined, source: MARKVSource): Promise<MARKVResume> {
  const runtimeFingerprint = computeRuntimeFingerprint(await engine.runtimeConfig());
  const d = marKvDecide(bytes, { model: await engine.modelInfo(), source, engine: engine.engine, engineVersion: await engine.engineVersion(), runtimeFingerprint });
  if (!d.use) return { used: false, reason: `${d.reason} : ${d.detail}`, tokensSkipped: 0 };
  try { await engine.loadState({ engine: d.cache.header.engine, engineVersion: d.cache.header.engineVersion, tokens: d.cache.header.tokens, blob: d.cache.blob }); }
  catch (err) {
    // loadState a pu modifier l'état du moteur avant d'échouer : on ne suppose rien et on le remet à zéro.
    try { await engine.resetState(); }
    catch (resetErr) { throw new MARKVError(`moteur dans un état inconnu après un échec de loadState (${(err as Error).message}) et remise à zéro impossible (${(resetErr as Error).message}) : ne pas poursuivre sur ce moteur`); }
    return { used: false, reason: `loadState refusé par le moteur : ${(err as Error).message}`, tokensSkipped: 0 };
  }
  return { used: true, tokensSkipped: d.cache.header.tokens };
}

/** Magasin local : `<dossier>/<sha256 de l'enveloppe>.kvc`. */
export class MARKVStore {
  constructor(private readonly dir: string) {}
  put(bytes: Buffer): string {
    const id = sha(bytes);
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const f = path.join(this.dir, `${id}.kvc`);
    if (!fs.existsSync(f)) {
      const tmp = `${f}.${crypto.randomBytes(16).toString('hex')}.tmp`;
      let fd: number | undefined;
      let created = false;
      try {
        fd = fs.openSync(tmp, 'wx', 0o600); created = true;
        fs.writeFileSync(fd, bytes); fs.fsyncSync(fd);
        fs.closeSync(fd); fd = undefined;
        try { fs.renameSync(tmp, f); created = false; }
        catch (err) { if (!fs.existsSync(f)) throw err; }
      } finally {
        if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* fermeture best effort */ } }
        if (created) { try { fs.unlinkSync(tmp); } catch { /* nettoyage best effort */ } }
      }
    }
    if (sha(fs.readFileSync(f)) !== id) throw new MARKVError(`cache ${id} déjà présent mais altéré sur le disque`);
    return id;
  }
  get(id: string): Buffer | undefined {
    if (!HASH.test(id)) return undefined;
    try { const b = fs.readFileSync(path.join(this.dir, `${id}.kvc`)); return sha(b) === id ? b : undefined; } catch { return undefined; }
  }
  list(): string[] {
    try { return fs.readdirSync(this.dir).filter((f) => /^[0-9a-f]{64}\.kvc$/.test(f)).map((f) => f.slice(0, 64)).sort(); } catch { return []; }
  }
  /** Premier cache dont l'en-tête désigne cette source (le plus récent n'est pas connu : l'appelant filtre avec `marKvDecide`). */
  findBySource(source: MARKVSource): Buffer[] {
    const out: Buffer[] = [];
    for (const id of this.list()) { const b = this.get(id); if (!b) continue; try { const h = marKvPeek(b); if (h.source.sha256 === source.sha256 && h.source.kind === source.kind) out.push(b); } catch { /* ignoré */ } }
    return out;
  }
}
