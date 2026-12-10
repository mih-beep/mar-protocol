/**
 * Lecture vérifiée de l'historique : « prouve-moi l'état à l'étape N », différences entre checkpoints,
 * et export d'un dossier de preuve autonome (sans le contenu des messages).
 * Module additif construit sur l'API publique de MARContentStore : rien n'est modifié dans le noyau.
 */
import { marHash, marVerifyChain, marVerifyCheckpoint, marVerifyLink, type MARCheckpoint } from './mar-core.js';
import { MARContentStore } from './content-store.js';
import { marMerkleProof, type MARMerkleProof } from './proof.js';
import { marVerifyCheckpointSignature, type MARSignature } from './signature.js';
import type { MARAnchorReceipt } from './anchor.js';

export class MARHistoryError extends Error {
  constructor(message: string) {
    super(`[MAR-History] ${message}`);
    this.name = 'MARHistoryError';
  }
}

export type MARSelector = { depth: number } | { hash: string };

export interface MARVerifiedState {
  checkpoint: MARCheckpoint;
  /** Historique complet jusqu'à ce checkpoint inclus, relu et revérifié contre les racines Merkle. */
  messages: string[];
  /** Nombre de checkpoints parcourus de la genèse à celui-ci (inclus). */
  chainLength: number;
}

/** Chaîne genèse -> tête de l'onglet, vérifiée. */
function verifiedChain(store: MARContentStore, tabId: string): MARCheckpoint[] {
  const head = store.headOf(tabId);
  if (!head) throw new MARHistoryError(`onglet inconnu ou vide : ${tabId}`);
  if (!marVerifyChain(head, store.lookup)) throw new MARHistoryError(`chaîne corrompue pour ${tabId}`);
  const chain: MARCheckpoint[] = [];
  for (let cp: MARCheckpoint | undefined = head; cp; ) {
    chain.push(cp);
    const key: string | null = cp.parentHash ?? cp.parentSessionHash ?? null;
    cp = key === null ? undefined : store.lookup(key);
  }
  return chain.reverse();
}

function indexOfSelector(chain: readonly MARCheckpoint[], tabId: string, sel: MARSelector): number {
  const idx =
    'hash' in sel
      ? chain.findIndex((c) => c.hash === sel.hash)
      : chain.findIndex((c) => c.sessionId === tabId && c.depth === sel.depth);
  if (idx < 0) throw new MARHistoryError('checkpoint introuvable dans la chaîne de cet onglet');
  return idx;
}

/** L'état exact à un checkpoint donné, après vérification de la chaîne et de chaque lot de messages. */
export function marStateAt(store: MARContentStore, tabId: string, selector: MARSelector): MARVerifiedState {
  const chain = verifiedChain(store, tabId);
  const idx = indexOfSelector(chain, tabId, selector);
  const messages: string[] = [];
  for (const cp of chain.slice(0, idx + 1)) {
    const batch = store.contentOf(cp.hash);
    if (!batch) throw new MARHistoryError(`contenu absent au checkpoint ${cp.hash}`);
    messages.push(...batch);
  }
  return { checkpoint: chain[idx], messages, chainLength: idx + 1 };
}

/** Messages scellés entre deux checkpoints (`from` exclu, `to` inclus). `from` doit précéder `to`. */
export function marDiffCheckpoints(
  store: MARContentStore,
  tabId: string,
  from: MARSelector,
  to: MARSelector
): { added: string[]; from: MARCheckpoint; to: MARCheckpoint } {
  const chain = verifiedChain(store, tabId);
  const a = indexOfSelector(chain, tabId, from);
  const b = indexOfSelector(chain, tabId, to);
  if (a > b) throw new MARHistoryError('le checkpoint de départ doit précéder celui d\'arrivée');
  const added: string[] = [];
  for (const cp of chain.slice(a + 1, b + 1)) {
    const batch = store.contentOf(cp.hash);
    if (!batch) throw new MARHistoryError(`contenu absent au checkpoint ${cp.hash}`);
    added.push(...batch);
  }
  return { added, from: chain[a], to: chain[b] };
}

/**
 * Preuve qu'un message précis fait partie de l'historique : le message, son checkpoint, et la preuve Merkle.
 * `messageIndex` est l'indice dans le lot scellé par `selector`.
 */
export function marProveMessageAt(
  store: MARContentStore,
  tabId: string,
  selector: MARSelector,
  messageIndex: number
): { checkpoint: MARCheckpoint; message: string; proof: MARMerkleProof } {
  const chain = verifiedChain(store, tabId);
  const cp = chain[indexOfSelector(chain, tabId, selector)];
  const batch = store.contentOf(cp.hash);
  if (!batch) throw new MARHistoryError(`contenu absent au checkpoint ${cp.hash}`);
  if (!Number.isSafeInteger(messageIndex) || messageIndex < 0 || messageIndex >= batch.length) {
    throw new MARHistoryError('indice de message hors limites');
  }
  return {
    checkpoint: cp,
    message: batch[messageIndex],
    proof: marMerkleProof(batch.map((m) => marHash(m)), messageIndex)
  };
}

// ---------------------------------------------------------------------------------------------
// Dossier de preuve autonome
// ---------------------------------------------------------------------------------------------

export const MAR_PROOF_BUNDLE_FORMAT = 'mar-proof/1' as const;

/**
 * Dossier de preuve : la chaîne de checkpoints (SANS le contenu des messages), plus une signature et un reçu
 * d'ancrage optionnels. Vérifiable par un tiers qui ne possède que ce fichier (et la clé publique de confiance).
 * `bundleHash` détecte une altération accidentelle du dossier ; il n'authentifie rien à lui seul.
 */
export interface MARProofBundle {
  format: typeof MAR_PROOF_BUNDLE_FORMAT;
  protocol: string;
  tabId: string;
  /** Chaîne de la tête vers la genèse. */
  chain: MARCheckpoint[];
  signature?: MARSignature;
  anchor?: MARAnchorReceipt;
  bundleHash: string;
}

function bundleHashOf(b: Omit<MARProofBundle, 'bundleHash'>): string {
  return marHash(JSON.stringify([b.format, b.protocol, b.tabId, b.chain.map((c) => c.hash), b.signature ?? null, b.anchor ?? null]));
}

export function marBuildProofBundle(
  store: MARContentStore,
  tabId: string,
  extras: { signature?: MARSignature; anchor?: MARAnchorReceipt } = {}
): MARProofBundle {
  const chain = verifiedChain(store, tabId).reverse().map((c) => ({ ...c }));
  const body: Omit<MARProofBundle, 'bundleHash'> = { format: MAR_PROOF_BUNDLE_FORMAT, protocol: 'MAR/1.1', tabId, chain };
  if (extras.signature) body.signature = extras.signature;
  if (extras.anchor) body.anchor = extras.anchor;
  return { ...body, bundleHash: bundleHashOf(body) };
}

export interface MARBundleVerdict {
  /**
   * Intégrité : chaîne et empreinte du dossier corrects, et aucune signature invalide. Par défaut, une signature présente
   * mais invérifiable (aucune clé de confiance) rend le dossier invalide ; voir `allowUntrustedSignature`.
   * `valid` n'établit PAS l'authenticité : pour cela, lire `authenticated`.
   */
  valid: boolean;
  /** Vrai seulement si une signature est présente ET correcte face à la clé de confiance fournie. */
  authenticated: boolean;
  chainValid: boolean;
  bundleHashValid: boolean;
  /** 'untrusted' : une signature est présente mais aucune clé de confiance n'a été fournie pour la vérifier. */
  signature: 'valid' | 'invalid' | 'absent' | 'untrusted';
  anchor: 'present' | 'absent';
  reasons: string[];
}

export interface MARVerifyBundleOptions {
  /** Clé publique attendue de l'auteur, obtenue par un autre canal que le dossier. Sans elle, une signature ne peut pas être vérifiée. */
  trustedPublicKey?: string;
  /**
   * Défaut : false. Si vrai, une signature présente mais invérifiable (aucune clé de confiance) ne rend plus le dossier invalide :
   * `valid` ne garantit alors que l'intégrité, et `authenticated` reste faux. N'agit que dans ce cas : une signature fausse échoue toujours.
   */
  allowUntrustedSignature?: boolean;
  /**
   * Défaut : false. Si vrai, le dossier n'est valide que si une signature correcte est vérifiée avec `trustedPublicKey`
   * (ferme le contournement par retrait de la signature). Prime sur `allowUntrustedSignature`.
   */
  requireSignature?: boolean;
}

/** Vérifie un dossier sans accès au store. Ne lève jamais. `reasons` peut être non vide même si `valid` est vrai (option d'assouplissement). */
export function marVerifyProofBundle(bundle: MARProofBundle, options: MARVerifyBundleOptions = {}): MARBundleVerdict {
  const reasons: string[] = [];
  let chainValid = false;
  let bundleHashValid = false;
  let signature: MARBundleVerdict['signature'] = 'absent';
  let anchor: MARBundleVerdict['anchor'] = 'absent';
  try {
    if (bundle?.format !== MAR_PROOF_BUNDLE_FORMAT) reasons.push('format inconnu');
    else if (!Array.isArray(bundle.chain) || bundle.chain.length === 0) reasons.push('chaîne vide');
    else {
      const byHash = new Map<string, MARCheckpoint>();
      for (const c of bundle.chain) if (marVerifyCheckpoint(c)) byHash.set(c.hash, c);
      chainValid = byHash.size === bundle.chain.length;
      if (!chainValid) reasons.push('checkpoint altéré ou en double');
      // Chaque maillon pointe vers le suivant de la liste ; la dernière entrée est la genèse de l'onglet
      // (parentHash null ; une éventuelle liaison vers une autre session n'est pas dans le dossier).
      for (let i = 0; chainValid && i < bundle.chain.length - 1; i++) {
        if (!marVerifyLink(bundle.chain[i], bundle.chain[i + 1])) chainValid = false;
      }
      if (chainValid && bundle.chain[bundle.chain.length - 1].parentHash !== null) chainValid = false;
      if (!chainValid && !reasons.length) reasons.push('chaîne rompue');
      const { bundleHash, ...body } = bundle;
      bundleHashValid = typeof bundleHash === 'string' && bundleHashOf(body) === bundleHash;
      if (!bundleHashValid) reasons.push('empreinte du dossier incorrecte');
      if (bundle.signature) {
        if (options.trustedPublicKey === undefined) {
          signature = 'untrusted';
          reasons.push('signature présente mais aucune clé de confiance fournie');
        } else if (marVerifyCheckpointSignature(bundle.chain[0], bundle.signature, options.trustedPublicKey)) {
          signature = 'valid';
        } else {
          signature = 'invalid';
          reasons.push('signature invalide');
        }
      }
      if (bundle.anchor) anchor = 'present';
    }
  } catch {
    reasons.push('dossier mal formé');
    chainValid = false;
    bundleHashValid = false;
  }
  if (options.requireSignature && signature !== 'valid') {
    reasons.push(signature === 'absent' ? 'signature exigée mais absente' : 'signature exigée mais non vérifiée');
  }
  const signatureOk =
    signature !== 'invalid' &&
    (signature !== 'untrusted' || options.allowUntrustedSignature === true) &&
    (!options.requireSignature || signature === 'valid');
  return {
    valid: chainValid && bundleHashValid && signatureOk,
    authenticated: signature === 'valid',
    chainValid,
    bundleHashValid,
    signature,
    anchor,
    reasons
  };
}
