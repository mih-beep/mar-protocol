/**
 * Mode régulé : MARStorage avec garde-fous imposés.
 *  - clé HMAC obligatoire, d'au moins 32 octets (impossible de l'oublier) ;
 *  - chaque sauvegarde est relue et réauditée avant d'être déclarée réussie ;
 *  - ancrage optionnel de l'empreinte du fichier auprès d'un MARAnchor.
 * Module additif : MARStorage n'est pas modifié, il est enveloppé.
 */
import { MARStorage, type MARSnapshotFile, type MARSnapshotState } from './mar-storage.js';
import type { MARAnchor, MARAnchorReceipt } from './anchor.js';

export const MAR_MIN_HMAC_BYTES = 32;

export interface MARRegulatedOptions {
  /** Obligatoire, au moins 32 octets. */
  hmacKey: Uint8Array | string;
  /** Si fourni, l'empreinte de chaque sauvegarde est ancrée. */
  anchor?: MARAnchor;
}

export interface MARRegulatedSaveResult {
  contentHash: string;
  mac: string;
  receipt?: MARAnchorReceipt;
}

export class MARRegulatedStorage {
  private storage: MARStorage;
  private anchor?: MARAnchor;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(storagePath: string, options: MARRegulatedOptions) {
    const key = options?.hmacKey;
    const len = typeof key === 'string' ? Buffer.byteLength(key, 'utf8') : key instanceof Uint8Array ? key.byteLength : 0;
    if (len < MAR_MIN_HMAC_BYTES) {
      throw new Error(`[MAR-Regulated] hmacKey obligatoire, ${MAR_MIN_HMAC_BYTES} octets minimum (reçu : ${len})`);
    }
    this.storage = new MARStorage(storagePath, { hmacKey: key, backup: true });
    this.anchor = options.anchor;
  }

  /**
   * Sauvegarde, relit et réaudite le fichier écrit, puis ancre son empreinte. Les appels sont sérialisés.
   * L'état est figé à l'APPEL, avant la mise en file : une modification de `state` pendant l'attente d'une
   * sauvegarde précédente n'atteint pas le fichier. La copie suit la même règle que MARStorage (JSON) : ce qui est
   * écrit est exactement ce qui était dans `state` à cet instant, et un état non sérialisable est refusé tout de suite.
   */
  public save(state: MARSnapshotState): Promise<MARRegulatedSaveResult> {
    let snapshot: MARSnapshotState;
    try {
      snapshot = JSON.parse(
        JSON.stringify({ headHash: state.headHash, checkpoints: state.checkpoints, pointers: state.pointers, patches: state.patches })
      );
    } catch (err) {
      return Promise.reject(err);
    }
    const run = this.queue.then(() => this.doSave(snapshot));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async doSave(state: MARSnapshotState): Promise<MARRegulatedSaveResult> {
    await this.storage.save(state);
    const written = await this.storage.load();
    if (written === null || this.storage.recoveredFromBackup || written.mac === undefined) {
      throw new Error('[MAR-Regulated] Le fichier écrit ne se relit pas comme attendu : sauvegarde refusée');
    }
    const receipt = this.anchor ? await this.anchor.anchor(written.contentHash) : undefined;
    return { contentHash: written.contentHash, mac: written.mac, receipt };
  }

  /** Chargement avec audit complet (structure, hash, MAC, chaîne). Lève si le MAC manque ou est faux. */
  public async load(): Promise<MARSnapshotFile | null> {
    return this.storage.load();
  }

  public get recoveredFromBackup(): boolean {
    return this.storage.recoveredFromBackup;
  }

  /** Vérifie un reçu d'ancrage ET qu'il correspond au fichier actuellement sur disque. */
  public async verifyAnchored(receipt: MARAnchorReceipt): Promise<boolean> {
    if (!this.anchor) return false;
    const current = await this.storage.load();
    if (current === null || current.contentHash !== receipt.hash) return false;
    return this.anchor.verify(receipt.hash, receipt);
  }
}
