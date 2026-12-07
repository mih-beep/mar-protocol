import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { MARCheckpoint, MAR_PROTOCOL, marHash, marVerifyCheckpoint, marVerifyLink } from './mar-core.js';

export interface MARSnapshotState {
  headHash: string | null;
  checkpoints: Record<string, MARCheckpoint>;
  pointers: Record<string, string>;
  /** Messages complets par checkpoint (le nom est celui du format disque ; il n'y a pas de différentiel). */
  patches: Record<string, string[]>;
}

export interface MARSnapshotFile extends MARSnapshotState {
  protocol: typeof MAR_PROTOCOL;
  savedAt: string;
  /** SHA-256 de (headHash, checkpoints, pointers, patches) : détecte toute corruption, y compris hors checkpoints. */
  contentHash: string;
  /** HMAC-SHA256(contentHash) si une clé est fournie : ajoute l'authenticité (un simple hash est falsifiable par qui peut écrire le fichier). */
  mac?: string;
}

export class MARCorruptionError extends Error {
  readonly code: 'MAR_CORRUPT' | 'MAR_VERSION';
  constructor(code: 'MAR_CORRUPT' | 'MAR_VERSION', message: string) {
    super(message);
    this.name = 'MARCorruptionError';
    this.code = code;
  }
}

export interface MARStorageOptions {
  /** Clé HMAC optionnelle (authentification du fichier). */
  hmacKey?: Uint8Array | string;
  /** Conserver la dernière version valide dans `<fichier>.bak` (défaut : true). */
  backup?: boolean;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function contentHashOf(s: MARSnapshotState): string {
  return marHash(JSON.stringify([s.headHash, s.checkpoints, s.pointers, s.patches]));
}

/**
 * Synchronise le répertoire pour rendre durable le renommage. Windows n'ouvre pas un répertoire pour le
 * synchroniser : cette étape y est omise, et la durabilité du renommage n'y est pas garantie.
 * Seules les erreurs « système de fichiers sans fsync de répertoire » (EINVAL, ENOTSUP) sont tolérées.
 */
async function fsyncDir(dir: string): Promise<void> {
  if (process.platform === 'win32') return;
  const h = await fs.open(dir, 'r');
  try {
    await h.sync();
  } catch (err: any) {
    if (err?.code !== 'EINVAL' && err?.code !== 'ENOTSUP') throw err;
  } finally {
    await h.close();
  }
}

export class MARStorage {
  private filePath: string;
  private bakPath: string;
  private hmacKey?: Uint8Array | string;
  private backup: boolean;
  private queue: Promise<void> = Promise.resolve();
  /** true si le dernier load() a dû se rabattre sur le fichier .bak. */
  public recoveredFromBackup = false;

  constructor(storagePath: string, options: MARStorageOptions = {}) {
    this.filePath = path.resolve(storagePath);
    this.bakPath = this.filePath + '.bak';
    this.hmacKey = options.hmacKey;
    this.backup = options.backup ?? true;
  }

  /**
   * Enregistre l'état. L'état est copié au moment de l'appel : les modifications ultérieures de l'objet
   * n'ont aucun effet sur le fichier. Ce qui est validé est exactement ce qui est écrit.
   * Ordre : sauvegarde de secours (si activée) écrite et renommée, puis fichier principal écrit, renommé, puis
   * répertoire synchronisé. Les appels concurrents sont sérialisés.
   * Si la synchronisation du répertoire échoue après le renommage, le fichier est en place mais sa durabilité
   * n'est pas confirmée : la promesse est rejetée.
   */
  public save(state: MARSnapshotState): Promise<void> {
    let body: MARSnapshotState;
    try {
      body = JSON.parse(
        JSON.stringify({ headHash: state.headHash, checkpoints: state.checkpoints, pointers: state.pointers, patches: state.patches })
      );
    } catch (err) {
      return Promise.reject(err);
    }
    const run = this.queue.then(() => this.doSave(body));
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async doSave(body: MARSnapshotState): Promise<void> {
    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });

    const contentHash = contentHashOf(body);
    const snapshot: MARSnapshotFile = { protocol: MAR_PROTOCOL, savedAt: new Date().toISOString(), ...body, contentHash };
    if (this.hmacKey !== undefined) snapshot.mac = createHmac('sha256', this.hmacKey).update(contentHash).digest('hex');
    const text = JSON.stringify(snapshot, null, 2);
    // Refuse d'écrire un état qui ne se rechargerait pas : on revalide le texte qui sera écrit.
    this.validate(JSON.parse(text));

    if (this.backup) await this.refreshBackup();
    await this.writeAtomic(this.filePath, text);
  }

  /**
   * Remplace le .bak par le fichier courant, seulement si celui-ci est valide : une bonne sauvegarde n'est jamais
   * écrasée par une corrompue. Une erreur d'E/S inattendue est propagée ; un fichier courant absent ou invalide non.
   */
  private async refreshBackup(): Promise<void> {
    let current: string;
    try {
      current = await fs.readFile(this.filePath, 'utf8');
    } catch (err: any) {
      if (err?.code === 'ENOENT') return; // premier enregistrement : rien à sauvegarder
      throw err;
    }
    try {
      this.validate(JSON.parse(current));
    } catch {
      return; // fichier courant corrompu : on garde l'ancien .bak
    }
    await this.writeAtomic(this.bakPath, current);
  }

  /**
   * Écriture atomique d'un fichier : temporaire créé en exclusivité (wx) avec un nom aléatoire de 128 bits et des
   * droits 0600, fsync, renommage, puis fsync du répertoire. Un temporaire n'est supprimé que s'il a été créé ici.
   */
  private async writeAtomic(target: string, text: string): Promise<void> {
    const tmpPath = `${target}.${process.pid}.${randomBytes(16).toString('hex')}.tmp`;
    let fh: fs.FileHandle | undefined;
    let created = false;
    try {
      fh = await fs.open(tmpPath, 'wx', 0o600);
      created = true;
      await fh.writeFile(text, 'utf8');
      await fh.sync();
      await fh.close();
      fh = undefined;
      await fs.rename(tmpPath, target);
    } catch (err) {
      if (fh) await fh.close().catch(() => undefined);
      if (created) await fs.rm(tmpPath, { force: true }).catch(() => undefined);
      throw err;
    }
    await fsyncDir(path.dirname(target));
  }

  /** Chargement avec audit intégral : structure, contentHash, MAC, chaque checkpoint et chaque maillon de la chaîne. */
  public async load(): Promise<MARSnapshotFile | null> {
    this.recoveredFromBackup = false;
    let primaryError: unknown = null;
    try {
      const s = await this.readValidated(this.filePath);
      if (s !== null) return s;
    } catch (err) {
      primaryError = err;
    }
    try {
      const b = await this.readValidated(this.bakPath);
      if (b !== null) {
        this.recoveredFromBackup = true;
        return b;
      }
    } catch {
      /* sauvegarde inutilisable aussi */
    }
    if (primaryError) throw primaryError;
    return null;
  }

  private async readValidated(file: string): Promise<MARSnapshotFile | null> {
    let raw: string;
    try {
      raw = await fs.readFile(file, 'utf8');
    } catch (err: any) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      throw new MARCorruptionError('MAR_CORRUPT', '[MAR-Storage] Fichier illisible ou tronqué (JSON invalide)');
    }
    return this.validate(data);
  }

  private validate(data: unknown): MARSnapshotFile {
    const bad = (msg: string) => new MARCorruptionError('MAR_CORRUPT', `[MAR-Storage] ALERTE CORRUPTION DISQUE : ${msg}`);
    if (!isRecord(data)) throw bad('structure racine invalide');
    if (data.protocol !== MAR_PROTOCOL) {
      throw new MARCorruptionError('MAR_VERSION', `[MAR-Storage] Version de protocole incompatible : ${String(data.protocol)}`);
    }
    const { headHash, checkpoints, pointers, patches, savedAt, contentHash, mac } = data;
    if (typeof savedAt !== 'string' || typeof contentHash !== 'string') throw bad('métadonnées manquantes');
    if (headHash !== null && typeof headHash !== 'string') throw bad('headHash invalide');
    if (!isRecord(checkpoints) || !isRecord(pointers) || !isRecord(patches)) throw bad('sections checkpoints/pointers/patches invalides');
    for (const v of Object.values(pointers)) if (typeof v !== 'string') throw bad('pointer invalide');
    for (const v of Object.values(patches)) if (!Array.isArray(v) || v.some((p) => typeof p !== 'string')) throw bad('patch invalide');

    const state = { headHash, checkpoints, pointers, patches } as MARSnapshotState;
    if (contentHashOf(state) !== contentHash) throw bad('contentHash incohérent (données modifiées ou tronquées)');

    if (this.hmacKey !== undefined) {
      const expected = createHmac('sha256', this.hmacKey).update(contentHash).digest();
      const given = typeof mac === 'string' ? Buffer.from(mac, 'hex') : Buffer.alloc(0);
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw bad('MAC invalide ou absent');
    }

    for (const [hash, value] of Object.entries(checkpoints)) {
      if (!isRecord(value)) throw bad(`checkpoint ${hash} invalide`);
      const cp = value as unknown as MARCheckpoint;
      if (cp.hash !== hash || !marVerifyCheckpoint(cp)) throw bad(`checkpoint ${hash} altéré`);
      const key = cp.parentHash ?? cp.parentSessionHash ?? null; // genèse liée : la tête de la session parente, dans le même fichier
      const parent = key === null ? null : (Object.hasOwn(checkpoints, key) ? (checkpoints[key] as MARCheckpoint) : undefined);
      if (!marVerifyLink(cp, parent)) throw bad(`chaîne rompue au checkpoint ${hash}`);
    }
    if (headHash !== null && !Object.hasOwn(checkpoints, headHash)) throw bad('headHash absent des checkpoints');

    return data as unknown as MARSnapshotFile;
  }
}
