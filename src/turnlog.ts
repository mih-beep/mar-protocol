/**
 * Journal des tours (Glass Box) : ce que le proxy a RÉELLEMENT envoyé au modèle et reçu, tour par tour.
 *
 * Un checkpoint MAR scelle la question et la réponse. Il ne scelle pas le prompt système, ni la sélection du RAG, ni le
 * choix des derniers messages : cette « entrée effective » n'existe nulle part ailleurs. Ce journal l'enregistre, chaîné
 * (chaque entrée contient l'empreinte de la précédente) et lié au checkpoint qui scelle la réponse.
 *
 * Ce que le journal prouve : l'entrée enregistrée est cohérente avec elle-même, avec la question et la réponse scellées, et
 * chaque message de contexte se retrouve dans le contenu scellé (voir src/audit.ts). Ce qu'il ne prouve PAS : que le proxy a bien
 * envoyé ces octets au modèle (c'est une déclaration du proxy, pas une preuve du modèle), ni quel modèle a répondu (le nom du
 * modèle est celui de la requête). Pour qu'une réécriture du journal soit détectée par un tiers, signez le manifeste d'audit
 * et ancrez-le (`mar export --with-audit --sign-key ... --anchor`).
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

const sha = (s: string): string => crypto.createHash('sha256').update(s).digest('hex');
export const MAR_TURN_ZERO = '0'.repeat(64);
const SESSION_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** JSON canonique : clés triées récursivement, pour que l'empreinte ne dépende pas de l'ordre d'écriture. */
export function marCanon(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return '[' + v.map(marCanon).join(',') + ']';
  const o = v as Record<string, unknown>;
  return '{' + Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => JSON.stringify(k) + ':' + marCanon(o[k])).join(',') + '}';
}

/** Remplace les gros contenus binaires (images en base64, data: URL) par leur empreinte : l'audit reste lisible et léger. */
export function marRedactBinary(v: unknown): unknown {
  if (typeof v === 'string') {
    if (v.length > 2000 && (/^data:[^,]*,/.test(v) || /^[A-Za-z0-9+/=\s]+$/.test(v))) return `[binaire sha256=${sha(v)} octets=${Buffer.byteLength(v)}]`;
    return v;
  }
  if (Array.isArray(v)) return v.map(marRedactBinary);
  if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, marRedactBinary(x)]));
  return v;
}

export type MARTurnOrigin = 'stable' | 'rag' | 'recent';
export interface MARTurnContextMessage { role: string; content: string; origin: MARTurnOrigin }
export interface MARTurnInput {
  /** Prompt système tel qu'envoyé par le client (texte ou blocs, binaires remplacés par leur empreinte). */
  system: unknown;
  /** Contexte reconstruit par MAR : préfixe stable, passages du RAG, derniers messages. */
  context: MARTurnContextMessage[];
  /** Tour courant du client (message de l'utilisateur, appels d'outils, résultats...), binaires remplacés par leur empreinte. */
  tail: unknown;
  windowSize: number;
  rag?: { returned: number; verified: number; unverified: number; rejected: number };
}
export interface MARTurnOutput { text: string; toolCalls: unknown[] }
export interface MARTurnDraft {
  session: string; ts: string; dialect: 'openai' | 'anthropic' | 'gemini' | 'direct';
  /** Nom du modèle de la REQUÊTE (déclaré, non prouvé par le checkpoint). */
  model?: string;
  parentHash: string | null; checkpointHash: string | null;
  /** Texte de la question tel qu'il est scellé. */
  question: string;
  input: MARTurnInput; output: MARTurnOutput;
}
export interface MARTurnRecord extends MARTurnDraft {
  v: 1; seq: number; sealed: boolean; inputHash: string; outputHash: string; prev: string; recordHash: string;
}

export const marInputHash = (i: MARTurnInput, dialect: string): string => sha(marCanon({ dialect, system: i.system, context: i.context.map((m) => [m.origin, m.role, m.content]), tail: i.tail }));
export const marOutputHash = (o: MARTurnOutput): string => sha(marCanon(o));
const recordHashOf = (r: Omit<MARTurnRecord, 'recordHash'>): string => sha(marCanon(r));

/** Vérifie la chaîne d'une suite d'enregistrements d'une session. */
export function marVerifyTurnRecords(session: string, records: readonly MARTurnRecord[]): { ok: true } | { ok: false; error: string; at: number } {
  let prev = MAR_TURN_ZERO;
  for (const [i, r] of records.entries()) {
    const bad = (error: string): { ok: false; error: string; at: number } => ({ ok: false, error, at: i });
    if (typeof r !== 'object' || r === null || r.v !== 1 || r.session !== session || r.seq !== i) return bad(`entrée ${i} : numéro ou session incohérents`);
    if (r.prev !== prev) return bad(`entrée ${i} : le chaînage est rompu (entrée supprimée, insérée ou réordonnée)`);
    const { recordHash, ...rest } = r;
    if (recordHashOf(rest) !== recordHash) return bad(`entrée ${i} : contenu modifié`);
    if (marInputHash(r.input, r.dialect) !== r.inputHash) return bad(`entrée ${i} : l'entrée enregistrée ne correspond plus à son empreinte`);
    if (marOutputHash(r.output) !== r.outputHash) return bad(`entrée ${i} : la sortie enregistrée ne correspond plus à son empreinte`);
    prev = recordHash;
  }
  return { ok: true };
}

/** Parse un fichier .jsonl du journal. Lève si une ligne n'est pas exactement ce que le journal écrit. */
export function marParseTurnLines(text: string): MARTurnRecord[] {
  const out: MARTurnRecord[] = [];
  for (const line of text.split('\n')) {
    if (line === '') continue;
    let r: MARTurnRecord;
    try { r = JSON.parse(line) as MARTurnRecord; } catch { throw new Error('journal des tours illisible (ligne JSON invalide)'); }
    if (marCanon(r) !== line) throw new Error('journal des tours : ligne non canonique (clés en double ou réécriture)');
    out.push(r);
  }
  return out;
}

export class MARTurnLog {
  private readonly mem = new Map<string, MARTurnRecord[]>();
  private readonly dir?: string;
  /** Sans dossier : journal en mémoire (tests, usage éphémère). */
  constructor(dir?: string) { this.dir = dir === undefined ? undefined : path.resolve(dir); }

  private file(session: string): string {
    if (!SESSION_RE.test(session)) throw new Error('session invalide');
    return path.join(this.dir!, `${session}.jsonl`);
  }

  public list(session: string): MARTurnRecord[] {
    if (this.dir === undefined) return [...(this.mem.get(session) ?? [])];
    let text: string;
    try { text = fs.readFileSync(this.file(session), 'utf8'); } catch (e: any) { if (e?.code === 'ENOENT') return []; throw e; }
    return marParseTurnLines(text);
  }

  public sessions(): string[] {
    if (this.dir === undefined) return [...this.mem.keys()].sort();
    try { return fs.readdirSync(this.dir).filter((f) => f.endsWith('.jsonl') && SESSION_RE.test(f.slice(0, -6))).map((f) => f.slice(0, -6)).sort(); } catch { return []; }
  }

  public verify(session: string): ReturnType<typeof marVerifyTurnRecords> {
    try { return marVerifyTurnRecords(session, this.list(session)); } catch (e) { return { ok: false, error: (e as Error).message, at: 0 }; }
  }

  /** Ajoute un tour. Refuse d'ajouter à un journal déjà altéré. */
  public append(draft: MARTurnDraft): MARTurnRecord {
    const existing = this.list(draft.session);
    const check = marVerifyTurnRecords(draft.session, existing);
    if (!check.ok) throw new Error(`journal des tours altéré (${check.error}) : ajout refusé`);
    const base = {
      ...draft, v: 1 as const, seq: existing.length, sealed: draft.checkpointHash !== null,
      inputHash: marInputHash(draft.input, draft.dialect), outputHash: marOutputHash(draft.output),
      prev: existing.length === 0 ? MAR_TURN_ZERO : existing[existing.length - 1].recordHash
    };
    const rec: MARTurnRecord = { ...base, recordHash: recordHashOf(base) };
    if (this.dir === undefined) { this.mem.set(draft.session, [...existing, rec]); return rec; }
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const fd = fs.openSync(this.file(draft.session), 'a', 0o600);
    try { fs.writeSync(fd, marCanon(rec) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    return rec;
  }
}
