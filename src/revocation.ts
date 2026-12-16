/**
 * Révocation de clés de signature : un journal chaîné et signé par une AUTORITÉ.
 *
 * Une révocation refuse l'USAGE d'un fichier signé par une clé révoquée ; elle ne touche pas à son intégrité (le `.mar` d'origine
 * reste identique et se vérifie toujours : sans `--revocations`, rien ne change).
 *
 * Format : une ligne JSON par enregistrement (JSONL), chaînés par `prev` et signés (domaine `revocation`) par la clé de l'autorité.
 *   { format, version, seq, prev, keyId, revokedAt, reason?, authority, recordHash, seal }
 * Limites à connaître :
 *  - `revokedAt` est la déclaration de l'autorité. Une signature antérieure à la révocation est refusée aussi : MAR ne sait pas
 *    quand un fichier a été signé (sauf à le prouver par un horodatage RFC 3161, `mar anchor-tsa`) ;
 *  - retirer les DERNIERS enregistrements du journal n'est pas détectable sans ancre externe (c'est un « rollback », comme pour un .mar) :
 *    conservez la tête du journal (`recordHash` du dernier enregistrement) ailleurs ;
 *  - la compromission de la clé de l'autorité n'est pas couverte.
 */
import * as crypto from 'node:crypto';
import { marKeyFingerprint, marSignDigest, marVerifyDigestSignature, type MARDigestSignature } from './signature.js';
import { marCanon } from './turnlog.js';

export const MAR_REVOCATION_FORMAT = 'MAR-REVOCATION';
const ZERO = '0'.repeat(64);
const HASH = /^[0-9a-f]{64}$/;

export class MARRevocationError extends Error {
  constructor(message: string) { super(message); this.name = 'MARRevocationError'; }
}

export interface MARRevocationBody { format: typeof MAR_REVOCATION_FORMAT; version: 1; seq: number; prev: string; keyId: string; revokedAt: string; reason?: string; authority: string }
export interface MARRevocationRecord extends MARRevocationBody { recordHash: string; seal: MARDigestSignature }

const hashOf = (b: MARRevocationBody): string => crypto.createHash('sha256').update(marCanon(b)).digest('hex');

/** Résultat de la lecture : l'ensemble des identifiants de clés révoquées et la tête du journal. */
export interface MARRevocations { revoked: Set<string>; records: MARRevocationRecord[]; head: string }

/** Lit et vérifie un journal : chaîne, numéros, signatures, et que l'autorité est celle que VOUS attendez (`authorityPublicKey`, obligatoire). */
export function marParseRevocations(text: string, authorityPublicKey: string): MARRevocations {
  if (!/^[0-9a-f]+$/.test(authorityPublicKey ?? '')) throw new MARRevocationError("la clé publique de l'autorité est obligatoire (sans elle, n'importe qui pourrait révoquer)");
  const records: MARRevocationRecord[] = [];
  let prev = ZERO;
  const lines = text.split('\n').filter((l) => l.trim() !== '');
  lines.forEach((line, i) => {
    let r: MARRevocationRecord;
    try { r = JSON.parse(line) as MARRevocationRecord; } catch { throw new MARRevocationError(`journal de révocation illisible (ligne ${i + 1})`); }
    if (r.format !== MAR_REVOCATION_FORMAT || r.version !== 1 || r.seq !== i || r.prev !== prev || !HASH.test(String(r.keyId)) || typeof r.revokedAt !== 'string' || Number.isNaN(Date.parse(r.revokedAt))) throw new MARRevocationError(`journal de révocation invalide à la ligne ${i + 1} (chaîne rompue ou enregistrement mal formé)`);
    const { recordHash, seal, ...body } = r;
    if (hashOf(body as MARRevocationBody) !== recordHash) throw new MARRevocationError(`journal de révocation altéré (ligne ${i + 1})`);
    if (r.authority !== authorityPublicKey) throw new MARRevocationError(`la ligne ${i + 1} n'est pas de l'autorité attendue (clé ${marKeyFingerprint(r.authority).slice(0, 16)}…)`);
    if (!marVerifyDigestSignature('revocation', recordHash, seal) || seal.publicKey !== authorityPublicKey) throw new MARRevocationError(`signature invalide sur la ligne ${i + 1}`);
    records.push(r); prev = recordHash;
  });
  return { revoked: new Set(records.map((r) => r.keyId)), records, head: prev };
}

/** Ajoute une révocation au journal (texte existant, éventuellement vide) et renvoie le nouveau texte. Vérifie d'abord l'existant. */
export function marRevoke(existing: string, keyId: string, authorityPrivateKey: string, options: { reason?: string; now?: Date } = {}): { text: string; record: MARRevocationRecord } {
  if (!HASH.test(keyId)) throw new MARRevocationError('identifiant de clé invalide (64 hexadécimaux : mar keygen l\'affiche, ou le SHA-256 de la clé publique)');
  const probe = marSignDigest('revocation', ZERO, authorityPrivateKey); // pour connaître la clé publique de l'autorité
  const cur = marParseRevocations(existing, probe.publicKey);
  if (cur.revoked.has(keyId)) throw new MARRevocationError('cette clé est déjà révoquée');
  const body: MARRevocationBody = { format: MAR_REVOCATION_FORMAT, version: 1, seq: cur.records.length, prev: cur.head, keyId, revokedAt: (options.now ?? new Date()).toISOString(), ...(options.reason ? { reason: options.reason } : {}), authority: probe.publicKey };
  const recordHash = hashOf(body);
  const record: MARRevocationRecord = { ...body, recordHash, seal: marSignDigest('revocation', recordHash, authorityPrivateKey) };
  return { text: (existing.trim() === '' ? '' : existing.replace(/\n*$/, '\n')) + JSON.stringify(record) + '\n', record };
}
