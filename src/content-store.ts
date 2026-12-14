/**
 * Content store de MAR : le CONTENU scellé que les checkpoints ne contiennent pas.
 * Un checkpoint est une preuve ; ce module garde le texte qu'elle désigne.
 */
import { marVerifyChain, marVerifyLink, type MARCheckpoint } from './mar-core.js';
import { ContentStoreError, freezeCheckpoint, freezeMessages, rootOf, parentKeyOf, type MARStore } from './store.js';
import type { MARSnapshotState } from './mar-storage.js';

export { ContentStoreError };

// ---------------------------------------------------------------------------------------------
// Content store : le CONTENU que les checkpoints ne contiennent pas
// ---------------------------------------------------------------------------------------------

/**
 * Garde le texte scellé (un checkpoint n'est qu'une preuve) et la tête de chaque session.
 * En mémoire : persistez-le (ex. via MARStorage) pour survivre à un redémarrage.
 * Chaque entrée est validée avant adoption et gardée sous forme gelée. `fullHistory` revérifie la chaîne
 * ET la racine Merkle de chaque lot : un store altéré est détecté.
 */
export class MARContentStore implements MARStore {
  private sealed = new Map<string, readonly string[]>();
  private checkpoints = new Map<string, MARCheckpoint>();
  private heads = new Map<string, string>();

  /**
   * Adopte un checkpoint et son contenu après validation complète : preuve, racine de Merkle, maillon parent
   * présent, et tête de session cohérente (pas de branche). Tout échec laisse le store intact.
   */
  public readonly onSeal = (cp: MARCheckpoint, messages: readonly string[]): void => {
    const copy = freezeCheckpoint(cp);
    const msgs = freezeMessages(messages);
    if (rootOf(msgs) !== copy.merkleRoot) {
      throw new ContentStoreError(`contenu ne correspondant pas à la preuve du checkpoint ${copy.hash}`);
    }
    const key = parentKeyOf(copy);
    if (key !== null) {
      const parent = this.checkpoints.get(key);
      if (parent === undefined || !marVerifyLink(copy, parent)) {
        throw new ContentStoreError(`maillon manquant ou invalide au checkpoint ${copy.hash}`);
      }
    }
    const current = this.heads.get(copy.sessionId);
    if (current !== undefined && current !== copy.hash && current !== copy.parentHash) {
      throw new ContentStoreError(`branche refusée pour ${copy.sessionId} : la tête courante n'est pas le parent`);
    }
    this.sealed.set(copy.hash, msgs);
    this.checkpoints.set(copy.hash, copy);
    this.heads.set(copy.sessionId, copy.hash);
  };

  public readonly lookup = (hash: string): MARCheckpoint | undefined => this.checkpoints.get(hash);

  public headOf(tabId: string): MARCheckpoint | undefined {
    const h = this.heads.get(tabId);
    return h ? this.checkpoints.get(h) : undefined;
  }

  /**
   * Contenu scellé d'un checkpoint, revérifié contre sa racine Merkle avant d'être rendu.
   * Renvoie undefined s'il est absent ; lève ContentStoreError s'il ne correspond plus à sa preuve (« altéré »).
   */
  public contentOf(hash: string): readonly string[] | undefined {
    const msgs = this.sealed.get(hash);
    if (!msgs) return undefined;
    const cp = this.checkpoints.get(hash);
    if (!cp) throw new ContentStoreError(`contenu sans checkpoint pour ${hash}`);
    if (rootOf(msgs) !== cp.merkleRoot) throw new ContentStoreError(`contenu altéré pour ${hash}`);
    return msgs;
  }

  /**
   * Exporte l'état pour MARStorage : checkpoints -> checkpoints, têtes -> pointers, messages complets -> patches.
   * Le champ `patches` garde le nom du format disque : il ne contient pas de différentiel, seulement les messages.
   * Les checkpoints exportés sont gelés : l'appelant ne peut pas modifier le store par ce biais.
   */
  public exportState(): MARSnapshotState {
    return {
      headHash: null,
      checkpoints: Object.fromEntries(this.checkpoints),
      pointers: Object.fromEntries(this.heads),
      patches: Object.fromEntries([...this.sealed].map(([h, m]) => [h, [...m]]))
    };
  }

  /**
   * Réimporte un état. Tout est revérifié avant d'être adopté (atomique) : validité de chaque checkpoint, contenu
   * présent et racine de Merkle conforme, liens de chaîne, têtes cohérentes. Un état invalide ne remplace rien.
   */
  public importState(state: MARSnapshotState): void {
    if (typeof state !== 'object' || state === null) throw new ContentStoreError('état invalide');
    if (typeof state.checkpoints !== 'object' || state.checkpoints === null) throw new ContentStoreError('état invalide : checkpoints');
    if (typeof state.patches !== 'object' || state.patches === null) throw new ContentStoreError('état invalide : patches');
    if (typeof state.pointers !== 'object' || state.pointers === null) throw new ContentStoreError('état invalide : pointers');

    const cps = new Map<string, MARCheckpoint>();
    const sealed = new Map<string, readonly string[]>();
    for (const [hash, raw] of Object.entries(state.checkpoints)) {
      const cp = freezeCheckpoint(raw);
      if (cp.hash !== hash) throw new ContentStoreError(`checkpoint ${hash} altéré`);
      const msgs = state.patches[hash];
      if (!Array.isArray(msgs)) throw new ContentStoreError(`contenu scellé absent pour ${hash}`);
      const frozen = freezeMessages(msgs);
      if (rootOf(frozen) !== cp.merkleRoot) throw new ContentStoreError(`contenu altéré pour ${hash}`);
      cps.set(hash, cp);
      sealed.set(hash, frozen);
    }
    for (const cp of cps.values()) {
      const key = cp.parentHash ?? cp.parentSessionHash ?? null; // genèse liée : la tête de la session parente
      const parent = key === null ? null : cps.get(key);
      if (key !== null && parent === undefined) throw new ContentStoreError(`maillon manquant au checkpoint ${cp.hash}`);
      if (!marVerifyLink(cp, parent)) throw new ContentStoreError(`chaîne rompue au checkpoint ${cp.hash}`);
    }
    const heads = new Map<string, string>();
    for (const [sid, hash] of Object.entries(state.pointers)) {
      const cp = cps.get(hash);
      if (!cp || cp.sessionId !== sid) throw new ContentStoreError(`tête incohérente pour ${sid}`);
      heads.set(sid, hash);
    }
    // headHash est null (export du store) ou l'empreinte d'un checkpoint vérifié ci-dessus. Tout autre valeur est refusée.
    if (state.headHash !== null && (typeof state.headHash !== 'string' || !cps.has(state.headHash))) {
      throw new ContentStoreError('headHash absent des checkpoints');
    }
    // Adoption atomique : rien n'a été modifié si une vérification plus haut a échoué.
    this.checkpoints = cps;
    this.sealed = sealed;
    this.heads = heads;
  }

  /** Tête de l'onglet après vérification de toute sa chaîne (O(d) : le store est en mémoire). Lève si corrompue. */
  public verifiedHead(tabId: string): MARCheckpoint | undefined {
    const head = this.headOf(tabId);
    if (head && !marVerifyChain(head, this.lookup)) throw new ContentStoreError(`chaîne corrompue pour ${tabId}`);
    return head;
  }

  public tabs(): string[] {
    return [...this.heads.keys()];
  }

  /**
   * Historique complet d'un onglet, dans l'ordre : d'abord la session parente si elle est liée, puis la sienne.
   * La chaîne est vérifiée avant lecture, puis la racine Merkle de chaque lot est revérifiée.
   */
  public fullHistory(tabId: string): string[] {
    const head = this.headOf(tabId);
    if (!head) return [];
    if (!marVerifyChain(head, this.lookup)) throw new ContentStoreError(`chaîne corrompue pour ${tabId}`);
    const parts: (readonly string[])[] = [];
    for (let cp: MARCheckpoint | undefined = head; cp; ) {
      const msgs = this.sealed.get(cp.hash);
      if (!msgs || rootOf(msgs) !== cp.merkleRoot) {
        throw new ContentStoreError(`contenu scellé absent ou altéré au checkpoint ${cp.hash}`);
      }
      parts.push(msgs);
      const key: string | null = cp.parentHash ?? cp.parentSessionHash ?? null;
      cp = key === null ? undefined : this.checkpoints.get(key);
    }
    return parts.reverse().flat();
  }
}
