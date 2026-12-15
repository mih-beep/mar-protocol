/**
 * Fichier d'ancre (`.anchor`) : les têtes de vos sessions et l'empreinte de votre `.mar`, dans un petit fichier TEXTE que vous
 * confiez à quelqu'un d'autre (e-mail, dépôt, horodatage RFC 3161, notaire...). Il sert de repère extérieur :
 *  - un `.mar` ancien (rollback) ou tronqué est reconnu, car il n'atteint plus la tête ancrée ;
 *  - un historique entièrement refabriqué (même cohérent) est reconnu, car l'ancre n'est pas dans sa chaîne.
 * Ce que l'ancre NE prouve PAS : la date, tant que vous ne l'avez pas fait horodater par un tiers (voir le README) ; l'auteur,
 * tant qu'elle n'est pas signée et que vous ne connaissez pas la clé par un autre canal.
 */
import * as crypto from 'node:crypto';
import { marSignDigest, marVerifyDigestSignature, type MARDigestSignature } from './signature.js';
import { parentKeyOf } from './store.js';
import type { MARFileContent } from './mar-file.js';

export const MAR_ANCHOR_FORMAT = 'MAR-ANCHOR';
const HASH = /^[0-9a-f]{64}$/;
const sha = (b: Buffer | string): string => crypto.createHash('sha256').update(b).digest('hex');

export interface MARAnchorSession { id: string; head: string; depth: number; messages: number }
export interface MARAnchorFile {
  format: typeof MAR_ANCHOR_FORMAT; version: 1; createdAt: string; agent: string;
  file: { sha256: string; bytes: number; globalHash: string };
  sessions: MARAnchorSession[];
  /** Empreinte du manifeste d'audit compagnon (`memoire.audit/audit.manifest.json`), si l'ancre le couvre. */
  audit?: { manifestSha256: string };
  signature?: MARDigestSignature;
}
export class MARAnchorFileError extends Error { constructor(m: string) { super(m); this.name = 'MARAnchorFileError'; } }

const bodyOf = (a: MARAnchorFile): string => JSON.stringify({ ...a, signature: undefined }, null, 2);
const digestOf = (a: MARAnchorFile): string => sha(bodyOf(a));

export function marCreateAnchor(bytes: Buffer, content: MARFileContent, options: { signingKey?: string; auditManifestSha256?: string; now?: Date } = {}): { anchor: MARAnchorFile; text: string } {
  const m = content.manifest;
  const anchor: MARAnchorFile = {
    format: MAR_ANCHOR_FORMAT, version: 1, createdAt: (options.now ?? new Date()).toISOString(), agent: m.agent,
    file: { sha256: sha(bytes), bytes: bytes.length, globalHash: m.globalHash },
    sessions: m.sessions.map((s) => ({ id: s.id, head: s.head.hash, depth: s.head.depth, messages: s.messages })),
    ...(options.auditManifestSha256 ? { audit: { manifestSha256: options.auditManifestSha256 } } : {})
  };
  if (options.signingKey) anchor.signature = marSignDigest('anchor', digestOf(anchor), options.signingKey);
  return { anchor, text: JSON.stringify(anchor, null, 2) + '\n' };
}

/** Lit une ancre. Refuse tout ce qui n'est pas exactement ce que `marCreateAnchor` écrit (clés en double, champs inconnus mal formés...). */
export function marParseAnchor(text: string | Buffer, trustedPublicKey?: string): MARAnchorFile {
  const raw = text.toString();
  let a: MARAnchorFile;
  try { a = JSON.parse(raw) as MARAnchorFile; } catch { throw new MARAnchorFileError("ancre illisible (JSON invalide)"); }
  if (typeof a !== 'object' || a === null || a.format !== MAR_ANCHOR_FORMAT || a.version !== 1) throw new MARAnchorFileError("ce n'est pas une ancre MAR");
  if (JSON.stringify(a, null, 2) + '\n' !== raw && JSON.stringify(a, null, 2) !== raw) throw new MARAnchorFileError('ancre mal formée (clés en double ou mise en forme inattendue)');
  const ok = typeof a.createdAt === 'string' && typeof a.agent === 'string' && a.file && HASH.test(a.file.sha256) && HASH.test(a.file.globalHash) && Number.isSafeInteger(a.file.bytes)
    && Array.isArray(a.sessions) && a.sessions.every((s) => typeof s.id === 'string' && HASH.test(s.head) && Number.isSafeInteger(s.depth) && s.depth >= 0 && Number.isSafeInteger(s.messages))
    && new Set(a.sessions.map((s) => s.id)).size === a.sessions.length;
  if (!ok) throw new MARAnchorFileError('ancre mal formée');
  if (a.signature !== undefined) {
    if (!marVerifyDigestSignature('anchor', digestOf(a), a.signature)) throw new MARAnchorFileError("la signature de l'ancre est invalide (ancre altérée)");
    if (trustedPublicKey !== undefined && a.signature.publicKey !== trustedPublicKey) throw new MARAnchorFileError("l'ancre est signée par une autre clé que celle que vous attendiez");
  } else if (trustedPublicKey !== undefined) throw new MARAnchorFileError("l'ancre n'est pas signée alors qu'une clé de confiance est exigée");
  return a;
}

export interface MARAnchorCheck { session: string; status: 'identique' | 'prolongée depuis l\'ancre' }
/**
 * Compare un `.mar` déjà vérifié à une ancre. Lève au premier écart, avec la cause :
 *  - session de l'ancre absente du fichier : troncature ;
 *  - fichier moins avancé que l'ancre : retour en arrière (rollback) ;
 *  - tête ancrée absente de la chaîne du fichier : historique différent (refabriqué ou divergent).
 * `strict` exige en plus le fichier exact (même empreinte d'octets) ; sinon un fichier qui PROLONGE l'ancre est accepté.
 */
export function marCheckAnchor(bytes: Buffer, content: MARFileContent, anchor: MARAnchorFile, strict = false): MARAnchorCheck[] {
  const out: MARAnchorCheck[] = [];
  for (const a of anchor.sessions) {
    const s = content.manifest.sessions.find((x) => x.id === a.id);
    if (!s) throw new MARFileAnchorError(`troncature : la session ${a.id} figure dans l'ancre mais pas dans le fichier`);
    if (s.head.depth < a.depth) throw new MARFileAnchorError(`retour en arrière (rollback) : la session ${a.id} s'arrête à la profondeur ${s.head.depth}, l'ancre est à ${a.depth}`);
    let cur = content.checkpoints.get(s.head.hash)?.cp;
    while (cur && cur.sessionId === a.id && cur.depth > a.depth) { const k = parentKeyOf(cur); cur = k === null ? undefined : content.checkpoints.get(k)?.cp; }
    if (!cur || cur.sessionId !== a.id || cur.depth !== a.depth || cur.hash !== a.head) throw new MARFileAnchorError(`historique différent : la tête ancrée de la session ${a.id} n'est pas dans la chaîne du fichier`);
    out.push({ session: a.id, status: s.head.hash === a.head ? 'identique' : "prolongée depuis l'ancre" });
  }
  if (strict && (sha(bytes) !== anchor.file.sha256 || bytes.length !== anchor.file.bytes)) throw new MARFileAnchorError("le fichier n'est pas exactement celui qui a été ancré (octets différents ; retirez --strict-anchor pour accepter un fichier qui prolonge l'ancre)");
  return out;
}
export class MARFileAnchorError extends Error { constructor(m: string) { super(m); this.name = 'MARFileAnchorError'; } }
