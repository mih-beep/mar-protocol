import { createHash } from 'node:crypto';
import * as diff from 'diff';

/**
 * MAR CORE - Memory Absolute Recall Protocol (v1.1)
 * Les 4 invariants fondamentaux. Noyau agnostique : zéro I/O, une seule
 * dépendance externe (`diff`). Toute modification exige une revue de sécurité
 * (voir CONTRIBUTING.md).
 */

export const MAR_PROTOCOL = 'MAR/1.1';
/** Valeur sentinelle de 64 caractères pour « aucun état » dans les charges utiles sérialisées (jamais dans un hash de checkpoint). */
export const MAR_ZERO_HASH = '0'.repeat(64);

const HEX64 = /^[0-9a-f]{64}$/;
// Surrogate UTF-16 isolé : Node l'encode en U+FFFD, deux chaînes distinctes auraient alors le même hash.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export function marIsHash(value: unknown): value is string {
  return typeof value === 'string' && HEX64.test(value);
}

// INVARIANT 1 : Le Hash (empreinte de confiance, coût indépendant de la taille de l'historique)
export function marHash(data: string): string {
  if (LONE_SURROGATE.test(data)) {
    throw new RangeError('[MAR] Chaîne mal formée (surrogate UTF-16 isolé) : hash ambigu refusé');
  }
  return createHash('sha256').update(data, 'utf8').digest('hex');
}

// INVARIANT 2 : Le Diff (patchs aller et retour ; non utilisé pour le stockage dans cette version)
export function marDiff(oldData: string, newData: string) {
  return {
    forward: diff.createPatch('v-old', oldData, newData),
    reverse: diff.createPatch('v-new', newData, oldData)
  };
}

/**
 * Applique un patch. Si `expectedHash` est fourni, le résultat est vérifié :
 * un patch peut s'appliquer "proprement" sur une base altérée hors du contexte
 * du hunk et produire un contenu faux sans lever d'erreur.
 */
export function marApplyDiff(baseData: string, patch: string, expectedHash?: string): string {
  const result = diff.applyPatch(baseData, patch);
  if (result === false) {
    throw new Error('[MAR] Integrity Error: Diff apply failed');
  }
  if (expectedHash !== undefined && marHash(result) !== expectedHash) {
    throw new Error('[MAR] Integrity Error: hash mismatch after diff apply');
  }
  return result;
}

// INVARIANT 3 : L'Arbre de Merkle (préfixage de domaine anti-collision)
export function marMerkleLeaf(hash: string): string {
  if (!marIsHash(hash)) throw new Error('[MAR] Une feuille Merkle doit être un hash SHA-256 hexadécimal');
  return marHash('leaf:' + hash);
}

export function marMerkleRoot(leaves: string[]): string {
  if (leaves.length === 0) return marHash('empty:');
  let level = leaves.map((h) => marMerkleLeaf(h));
  while (level.length > 1) {
    const nextLevel: string[] = [];
    for (let i = 0; i < level.length; i += 2) {
      if (i + 1 < level.length) {
        nextLevel.push(marHash('node:' + level[i] + level[i + 1]));
      } else {
        nextLevel.push(level[i]); // Promotion sans duplication (immunisé contre l'attaque duplicate-leaf)
      }
    }
    level = nextLevel;
  }
  return level[0];
}

// INVARIANT 4 : Le Dual Checkpoint (État machine vs résumé humain)
export interface MARCheckpoint {
  sessionId: string;
  depth: number;
  parentHash: string | null;
  merkleRoot: string;
  summary: string; // Navigation humaine. NB : fait partie de l'identité (hash) du checkpoint.
  /**
   * Liaison inter-session (optionnelle). Présente uniquement sur la genèse d'une session liée (depth 0, parentHash null) :
   * empreinte de la tête de la session parente. Absente, elle n'entre pas dans le hash : les checkpoints non liés gardent leur empreinte.
   */
  parentSessionHash?: string;
  hash: string;    // Preuve cryptographique de cohérence du checkpoint
}

function checkpointPayload(
  sessionId: string,
  depth: number,
  parentHash: string | null,
  merkleRoot: string,
  summary: string,
  parentSessionHash?: string
): string {
  // Encodage JSON : sans ambiguïté de séparateur, null != "GENESIS", surrogates isolés échappés.
  const fields: (string | number | null)[] = [MAR_PROTOCOL + ':checkpoint', sessionId, depth, parentHash, merkleRoot, summary];
  // Le 7e élément n'existe que pour une genèse liée : un payload à 6 éléments et un à 7 ne peuvent jamais être égaux.
  if (parentSessionHash !== undefined) fields.push(parentSessionHash);
  return JSON.stringify(fields);
}

function isWellFormed(cp: MARCheckpoint): boolean {
  const linked = cp.parentSessionHash !== undefined;
  return (
    typeof cp.sessionId === 'string' && cp.sessionId.length > 0 &&
    Number.isSafeInteger(cp.depth) && cp.depth >= 0 &&
    (cp.parentHash === null ? cp.depth === 0 : marIsHash(cp.parentHash) && cp.depth > 0) &&
    // Une liaison inter-session n'existe qu'à la genèse de la session.
    (!linked || (cp.parentHash === null && marIsHash(cp.parentSessionHash))) &&
    marIsHash(cp.merkleRoot) &&
    typeof cp.summary === 'string'
  );
}

export function marCreateCheckpoint(
  sessionId: string,
  depth: number,
  parentHash: string | null,
  merkleRoot: string,
  summary: string,
  parentSessionHash?: string
): MARCheckpoint {
  const cp: MARCheckpoint = { sessionId, depth, parentHash, merkleRoot, summary, hash: '' };
  if (parentSessionHash !== undefined) cp.parentSessionHash = parentSessionHash;
  if (!isWellFormed(cp)) throw new Error('[MAR] Checkpoint mal formé (sessionId, depth, parentHash, merkleRoot ou parentSessionHash invalide)');
  cp.hash = marHash(checkpointPayload(sessionId, depth, parentHash, merkleRoot, summary, parentSessionHash));
  return cp;
}

export function marVerifyCheckpoint(cp: MARCheckpoint): boolean {
  if (typeof cp !== 'object' || cp === null || !isWellFormed(cp)) return false;
  try {
    return marHash(checkpointPayload(cp.sessionId, cp.depth, cp.parentHash, cp.merkleRoot, cp.summary, cp.parentSessionHash)) === cp.hash;
  } catch {
    return false;
  }
}

/**
 * Vérifie le maillon cp -> parent. Trois cas :
 * - parentHash défini : même session, depth = parent.depth + 1, parentHash = hash du parent ;
 * - genèse liée (parentSessionHash défini) : le parent est la tête d'une AUTRE session, de hash parentSessionHash ;
 * - genèse simple : pas de parent.
 */
export function marVerifyLink(cp: MARCheckpoint, parent?: MARCheckpoint | null): boolean {
  if (!marVerifyCheckpoint(cp)) return false;
  if (cp.parentHash === null) {
    if (cp.parentSessionHash === undefined) return true;
    return !!parent && parent.hash === cp.parentSessionHash && parent.sessionId !== cp.sessionId;
  }
  return !!parent && parent.hash === cp.parentHash && parent.sessionId === cp.sessionId && parent.depth + 1 === cp.depth;
}

/**
 * Vérifie toute la chaîne head -> genèse, en suivant les liaisons inter-session. Coût O(longueur).
 * Un ensemble des hash déjà visités interdit les boucles (impossibles sans collision SHA-256, vérifiées quand même).
 */
export function marVerifyChain(head: MARCheckpoint, lookup: (hash: string) => MARCheckpoint | undefined): boolean {
  const visited = new Set<string>();
  let cur = head;
  for (;;) {
    if (visited.has(cur.hash)) return false;
    visited.add(cur.hash);
    const key = cur.parentHash ?? cur.parentSessionHash ?? null;
    const parent = key === null ? null : lookup(key);
    if (!marVerifyLink(cur, parent)) return false;
    if (!parent) return true;
    cur = parent;
  }
}
