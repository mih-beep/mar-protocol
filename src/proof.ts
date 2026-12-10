/**
 * Preuves d'inclusion Merkle : prouver qu'UN message appartient à un checkpoint sans révéler les autres.
 * Module additif : il réutilise les primitives du noyau (marMerkleLeaf, marHash) sans les modifier.
 * La structure suit exactement marMerkleRoot : feuille préfixée « leaf: », nœud préfixé « node: »,
 * nœud impair promu sans duplication.
 */
import { marHash, marIsHash, marMerkleLeaf, marVerifyCheckpoint, type MARCheckpoint } from './mar-core.js';

export interface MARMerkleStep {
  /** Côté du frère par rapport au nœud courant. */
  side: 'left' | 'right';
  hash: string;
}

export interface MARMerkleProof {
  /** Empreinte brute de la feuille (SHA-256 du message), avant préfixage de domaine. */
  leafHash: string;
  steps: MARMerkleStep[];
  root: string;
}

const MAX_STEPS = 64; // 2^64 feuilles : au-delà, la preuve est forcément mal formée

/** Preuve d'inclusion de la feuille `index` dans l'arbre construit comme marMerkleRoot(leaves). */
export function marMerkleProof(leaves: readonly string[], index: number): MARMerkleProof {
  if (!Number.isSafeInteger(index) || index < 0 || index >= leaves.length) {
    throw new RangeError('[MAR-Proof] Index de feuille hors limites');
  }
  let level = leaves.map((h) => marMerkleLeaf(h));
  let i = index;
  const steps: MARMerkleStep[] = [];
  while (level.length > 1) {
    if (i % 2 === 0) {
      if (i + 1 < level.length) steps.push({ side: 'right', hash: level[i + 1] });
      // sinon : promu sans frère, aucune étape
    } else {
      steps.push({ side: 'left', hash: level[i - 1] });
    }
    const next: string[] = [];
    for (let j = 0; j < level.length; j += 2) {
      next.push(j + 1 < level.length ? marHash('node:' + level[j] + level[j + 1]) : level[j]);
    }
    level = next;
    i = Math.floor(i / 2);
  }
  return { leafHash: leaves[index], steps, root: level[0] };
}

/** Vérifie la preuve. Si `expectedRoot` est fourni, la racine de la preuve doit lui être égale. Ne lève jamais. */
export function marVerifyMerkleProof(proof: MARMerkleProof, expectedRoot?: string): boolean {
  try {
    if (typeof proof !== 'object' || proof === null) return false;
    if (!marIsHash(proof.leafHash) || !marIsHash(proof.root)) return false;
    if (!Array.isArray(proof.steps) || proof.steps.length > MAX_STEPS) return false;
    if (expectedRoot !== undefined && proof.root !== expectedRoot) return false;
    let cur = marMerkleLeaf(proof.leafHash);
    for (const s of proof.steps) {
      if (typeof s !== 'object' || s === null || !marIsHash(s.hash)) return false;
      if (s.side === 'right') cur = marHash('node:' + cur + s.hash);
      else if (s.side === 'left') cur = marHash('node:' + s.hash + cur);
      else return false;
    }
    return cur === proof.root;
  } catch {
    return false;
  }
}

/** Preuve d'inclusion du message `index` dans un lot (celui qu'un checkpoint a scellé). */
export function marProveMessage(messages: readonly string[], index: number): MARMerkleProof {
  return marMerkleProof(messages.map((m) => marHash(m)), index);
}

/**
 * Vérifie qu'un message appartient bien au checkpoint : checkpoint valide, message = feuille de la preuve,
 * preuve rattachée à la racine Merkle du checkpoint. Ne lève jamais.
 */
export function marVerifyMessageProof(message: string, proof: MARMerkleProof, checkpoint: MARCheckpoint): boolean {
  try {
    if (!marVerifyCheckpoint(checkpoint)) return false;
    if (typeof proof !== 'object' || proof === null || proof.leafHash !== marHash(message)) return false;
    return marVerifyMerkleProof(proof, checkpoint.merkleRoot);
  } catch {
    return false;
  }
}
