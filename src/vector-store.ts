/**
 * Stockage des vecteurs du RAG sémantique : un fichier JSONL par onglet, une ligne par chunk.
 *
 *   <dir>/<empreinte de l'onglet>/index.jsonl
 *   { chunkHash, messageHash, checkpointHash, index, offset, length, vector, fingerprint, indexedAt }
 *
 * - Ajout seul : chaque chunk est une ligne écrite à la suite. Une ligne abîmée (coupure de courant) est ignorée et comptée,
 *   elle ne bloque jamais le chargement.
 * - Lecture en mémoire au premier accès à l'onglet ; la recherche est un cosinus exhaustif (suffisant pour quelques dizaines
 *   de milliers de chunks sur un téléphone).
 * - Empreinte : chaque ligne porte celle du moteur qui l'a calculée. Si le moteur change, l'index n'est PAS réutilisé :
 *   `search` lève `model-changed` et `stats` le signale. Aucun résultat n'est mélangé en silence.
 * - Pas de dépendance : fs natif et crypto. Les vecteurs ne contiennent rien de secret, mais le fichier est créé en 0600.
 *
 * Les chunks ne contiennent pas leur texte : seulement l'emplacement (offset, length) dans le message scellé. Le texte est
 * relu dans le store de MAR et revérifié au moment de la recherche (voir rag-semantic.ts).
 */
import { createHash } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';

export interface VectorChunkRecord {
  /** SHA-256 du texte du chunk. Un chunk altéré ne correspond plus. */
  chunkHash: string;
  /** SHA-256 du contenu scellé du message source. */
  messageHash: string;
  /** Lot scellé qui contient le message (référence MAR). */
  checkpointHash: string;
  /** Position du message dans son lot. */
  index: number;
  /** Position du chunk dans le message, en caractères UTF-16. */
  offset: number;
  length: number;
  vector: number[];
  fingerprint: string;
  indexedAt: string;
}

export type VectorStoreErrorCode = 'model-changed' | 'bad-record';

export class MARVectorStoreError extends Error {
  constructor(message: string, public readonly code: VectorStoreErrorCode) {
    super(message);
    this.name = 'MARVectorStoreError';
  }
}

export interface VectorHit {
  record: VectorChunkRecord;
  cosine: number;
}

export interface VectorStats {
  chunks: number;
  /** Empreinte du moteur qui a rempli l'index (null si l'index est vide). */
  fingerprint: string | null;
  diskBytes: number;
  /** Lignes ignorées au chargement (JSON abîmé). */
  corruptLines: number;
  /** Vrai si l'index a été calculé avec un autre moteur que celui demandé. */
  invalid: boolean;
  reason?: 'model-changed';
}

export interface MARVectorStoreOptions {
  /** Dossier racine (par exemple <dataDir>/rag/embeddings). Créé à la première écriture. */
  dir: string;
}

interface TabIndex {
  records: VectorChunkRecord[];
  vectors: Float32Array[];
  norms: number[];
  keys: Set<string>;
  fingerprints: Set<string>;
  corruptLines: number;
  bytes: number;
}

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

const keyOf = (r: Pick<VectorChunkRecord, 'checkpointHash' | 'index' | 'offset'>) => `${r.checkpointHash}:${r.index}:${r.offset}`;

function assertRecord(r: VectorChunkRecord): void {
  const bad = (why: string): never => {
    throw new MARVectorStoreError(`enregistrement de vecteur invalide : ${why}`, 'bad-record');
  };
  if (typeof r.vector !== 'object' || !Array.isArray(r.vector) || r.vector.length === 0) bad('vecteur vide');
  if (!r.vector.every((x) => typeof x === 'number' && Number.isFinite(x))) bad('vecteur non numérique');
  if (!Number.isSafeInteger(r.index) || r.index < 0 || !Number.isSafeInteger(r.offset) || r.offset < 0 || !Number.isSafeInteger(r.length) || r.length <= 0) bad('position invalide');
  for (const k of ['chunkHash', 'messageHash', 'checkpointHash', 'fingerprint'] as const) {
    if (typeof r[k] !== 'string' || r[k] === '') bad(`champ « ${k} » manquant`);
  }
}

const digestOf = (tab: string) => createHash('sha256').update(tab).digest('hex').slice(0, 32);

export class MARVectorStore {
  private readonly dir: string;
  private readonly tabs = new Map<string, Promise<TabIndex>>();
  private writes: Promise<unknown> = Promise.resolve();

  constructor(options: MARVectorStoreOptions) {
    this.dir = options.dir;
  }

  private fileOf(tab: string): string {
    return path.join(this.dir, digestOf(tab), 'index.jsonl');
  }

  /** Charge l'onglet une seule fois. Une ligne abîmée est comptée et ignorée ; le reste reste utilisable. */
  private load(tab: string): Promise<TabIndex> {
    let cached = this.tabs.get(tab);
    if (cached === undefined) {
      cached = (async (): Promise<TabIndex> => {
        const index: TabIndex = { records: [], vectors: [], norms: [], keys: new Set(), fingerprints: new Set(), corruptLines: 0, bytes: 0 };
        let text: string;
        try {
          text = await fsp.readFile(this.fileOf(tab), 'utf8');
        } catch {
          return index;
        }
        index.bytes = Buffer.byteLength(text, 'utf8');
        for (const line of text.split('\n')) {
          if (line.trim() === '') continue;
          let r: VectorChunkRecord;
          try {
            r = JSON.parse(line) as VectorChunkRecord;
            assertRecord(r);
          } catch {
            index.corruptLines++;
            continue;
          }
          if (index.keys.has(keyOf(r))) continue;
          this.add(index, r);
        }
        return index;
      })();
      this.tabs.set(tab, cached);
    }
    return cached;
  }

  private add(index: TabIndex, r: VectorChunkRecord): void {
    const v = Float32Array.from(r.vector);
    let n = 0;
    for (let i = 0; i < v.length; i++) n += v[i] * v[i];
    index.records.push(r);
    index.vectors.push(v);
    index.norms.push(Math.sqrt(n));
    index.keys.add(keyOf(r));
    index.fingerprints.add(r.fingerprint);
  }

  /**
   * Dernière tête de chaîne entièrement indexée pour cet onglet (null si jamais indexé). Sert à ne traiter que les lots
   * apparus depuis, comme le moteur FTS5. Un lot sans contenu indexable n'a pas de chunk, mais il fait avancer cette tête.
   */
  public async getProgress(tab: string): Promise<string | null> {
    try {
      const raw = JSON.parse(await fsp.readFile(path.join(path.dirname(this.fileOf(tab)), 'progress.json'), 'utf8')) as { head?: unknown };
      return typeof raw.head === 'string' ? raw.head : null;
    } catch {
      return null;
    }
  }

  public async setProgress(tab: string, head: string): Promise<void> {
    const dir = path.dirname(this.fileOf(tab));
    await fsp.mkdir(dir, { recursive: true, mode: DIR_MODE });
    const file = path.join(dir, 'progress.json');
    const tmp = `${file}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify({ head }) + '\n', { mode: FILE_MODE });
    await fsp.rename(tmp, file);
  }

  /** Ajoute un chunk. Renvoie false si ce chunk (même lot, même message, même offset) existe déjà. */
  public put(tab: string, record: VectorChunkRecord): Promise<boolean> {
    const run = this.writes.then(async () => {
      assertRecord(record);
      const index = await this.load(tab);
      if (index.keys.has(keyOf(record))) return false;
      const file = this.fileOf(tab);
      await fsp.mkdir(path.dirname(file), { recursive: true, mode: DIR_MODE });
      const line = JSON.stringify(record) + '\n';
      await fsp.appendFile(file, line, { mode: FILE_MODE });
      index.bytes += Buffer.byteLength(line, 'utf8');
      this.add(index, record);
      return true;
    });
    this.writes = run.catch(() => undefined);
    return run;
  }

  /**
   * Top-K par cosinus parmi les chunks de l'onglet. Lève `model-changed` si l'index contient des vecteurs d'un autre moteur
   * que `fingerprint` : on ne compare jamais des vecteurs issus de deux modèles.
   */
  public async search(tab: string, query: readonly number[], options: { topK: number; fingerprint: string }): Promise<VectorHit[]> {
    const index = await this.load(tab);
    if (index.records.length === 0) return [];
    if (index.fingerprints.size !== 1 || !index.fingerprints.has(options.fingerprint)) {
      throw new MARVectorStoreError("l'index sémantique a été calculé avec un autre modèle : réindexation nécessaire", 'model-changed');
    }
    let qn = 0;
    for (const x of query) qn += x * x;
    qn = Math.sqrt(qn);
    const hits: VectorHit[] = [];
    for (let i = 0; i < index.records.length; i++) {
      const v = index.vectors[i];
      if (v.length !== query.length) throw new MARVectorStoreError('dimension de la requête différente de l’index', 'bad-record');
      let dot = 0;
      for (let j = 0; j < v.length; j++) dot += v[j] * query[j];
      const denom = qn * index.norms[i];
      hits.push({ record: index.records[i], cosine: denom === 0 ? 0 : dot / denom });
    }
    hits.sort((a, b) => b.cosine - a.cosine);
    return hits.slice(0, Math.max(1, options.topK));
  }

  /** Vide l'index d'un onglet (fichier supprimé). */
  public async clear(tab: string): Promise<void> {
    const run = this.writes.then(async () => {
      this.tabs.delete(tab);
      await fsp.rm(path.dirname(this.fileOf(tab)), { recursive: true, force: true });
    });
    this.writes = run.catch(() => undefined);
    return run;
  }

  /** Vide tous les onglets (utile après un changement de modèle). */
  public async clearAll(): Promise<void> {
    const run = this.writes.then(async () => {
      this.tabs.clear();
      await fsp.rm(this.dir, { recursive: true, force: true });
    });
    this.writes = run.catch(() => undefined);
    return run;
  }

  /**
   * État d'un index. Avec `current`, indique si l'index est périmé (moteur changé) : `invalid: true`, `reason: 'model-changed'`.
   */
  public async stats(tab: string, current?: string): Promise<VectorStats> {
    const index = await this.load(tab);
    const fingerprints = [...index.fingerprints];
    const stored = fingerprints.length === 1 ? fingerprints[0] : fingerprints.length === 0 ? null : fingerprints.join(' + ');
    const mismatch = current !== undefined && fingerprints.some((f) => f !== current);
    return {
      chunks: index.records.length,
      fingerprint: stored,
      diskBytes: index.bytes,
      corruptLines: index.corruptLines,
      invalid: mismatch,
      ...(mismatch ? { reason: 'model-changed' as const } : {}),
    };
  }
}

