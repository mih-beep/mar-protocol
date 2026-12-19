/**
 * Adaptateur ONNX local : les embeddings se calculent sur l'appareil, sans réseau, à partir d'un modèle embarqué.
 *
 * Le dossier du modèle contient un `manifest.json` et les fichiers qu'il liste, chacun avec son SHA-256 :
 *   <modelDir>/manifest.json        { model, source, dtype, dimensions, prefixes?, files: [{ path, sha256 }] }
 *   <modelDir>/config.json, tokenizer.json, tokenizer_config.json, onnx/model_quantized.onnx, …
 *
 * À la première utilisation, chaque fichier est revérifié contre son empreinte : un modèle modifié ou incomplet est refusé
 * avant tout calcul (pas de résultats bizarres en silence). Le calcul lui-même est confié à un « extracteur » fourni par
 * `loadWithTransformers` (@huggingface/transformers, moteur ONNX). Ce moteur n'est pas une dépendance du SDK : sans lui,
 * l'erreur `engine-unavailable` est explicite. Les tests injectent un extracteur factice.
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { MAREmbeddingsError, assertVector, type EmbeddingFingerprint, type EmbeddingRole, type MAREmbeddings } from './embeddings.js';

export const EMBED_MANIFEST = 'manifest.json';
/** Passages calculés d'un coup : borne la mémoire d'un téléphone. */
const MAX_BATCH = 8;

export interface EmbedModelFile {
  path: string;
  /** SHA-256 épinglé. `null` : non épinglé (développement seulement, un avertissement est émis). */
  sha256: string | null;
}

export interface EmbedModelManifest {
  /** Nom court affiché et stocké dans l'empreinte, par exemple « multilingual-e5-small ». */
  model: string;
  /** Origine du modèle (informatif), par exemple « Xenova/multilingual-e5-small ». */
  source: string;
  /** Type de poids transmis au moteur, par exemple « q8 » (int8). */
  dtype: string;
  dimensions: number;
  /** Préfixes de tâche attendus par le modèle (e5 : « query: » et « passage: »). */
  prefixes?: { query?: string; passage?: string };
  files: EmbedModelFile[];
}

const HEX64 = /^[0-9a-f]{64}$/;

/** Valide un manifeste : aucun chemin absolu ni « .. », empreintes au format SHA-256, dimensions raisonnables. */
export function parseManifest(raw: unknown): EmbedModelManifest {
  const bad = (why: string): never => {
    throw new MAREmbeddingsError(`manifeste du modèle invalide : ${why}`, 'model-files-missing');
  };
  if (typeof raw !== 'object' || raw === null) bad('ce n’est pas un objet');
  const m = raw as Record<string, unknown>;
  for (const key of ['model', 'source', 'dtype'] as const) {
    if (typeof m[key] !== 'string' || (m[key] as string).trim() === '') bad(`champ « ${key} » manquant`);
  }
  if (!Number.isSafeInteger(m.dimensions) || (m.dimensions as number) < 1 || (m.dimensions as number) > 8192) bad('dimensions hors bornes');
  if (!Array.isArray(m.files) || m.files.length === 0) bad('aucun fichier listé');
  const files: EmbedModelFile[] = (m.files as unknown[]).map((f) => {
    const x = f as Record<string, unknown>;
    if (typeof x?.path !== 'string' || x.path === '' || path.isAbsolute(x.path) || x.path.split(/[\\/]/).includes('..')) bad('chemin de fichier non autorisé');
    if (x.sha256 !== null && (typeof x.sha256 !== 'string' || !HEX64.test(x.sha256))) bad(`empreinte SHA-256 invalide pour ${String(x.path)}`);
    return { path: x.path as string, sha256: x.sha256 as string | null };
  });
  let prefixes: EmbedModelManifest['prefixes'];
  if (m.prefixes !== undefined) {
    const p = m.prefixes as Record<string, unknown>;
    if (typeof p !== 'object' || p === null) bad('préfixes invalides');
    prefixes = {};
    for (const role of ['query', 'passage'] as const) {
      if (p[role] !== undefined) {
        if (typeof p[role] !== 'string') bad('préfixe invalide');
        prefixes[role] = p[role] as string;
      }
    }
  }
  return {
    model: m.model as string,
    source: m.source as string,
    dtype: m.dtype as string,
    dimensions: m.dimensions as number,
    files,
    ...(prefixes ? { prefixes } : {}),
  };
}

export async function readManifest(modelDir: string): Promise<EmbedModelManifest> {
  let text: string;
  try {
    text = await fsp.readFile(path.join(modelDir, EMBED_MANIFEST), 'utf8');
  } catch {
    throw new MAREmbeddingsError(`modèle local absent : ${EMBED_MANIFEST} introuvable dans ${modelDir}`, 'model-not-bundled', { dir: modelDir });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new MAREmbeddingsError('manifeste du modèle illisible (JSON invalide)', 'model-files-missing');
  }
  return parseManifest(raw);
}

/**
 * Vérifie seulement la présence des fichiers listés (sans les hacher : rapide, utilisable au démarrage pour savoir si le
 * moteur local est disponible). Renvoie la raison du premier fichier manquant.
 */
export async function localModelPresent(modelDir: string): Promise<{ ok: true; manifest: EmbedModelManifest } | { ok: false; reason: string }> {
  let manifest: EmbedModelManifest;
  try {
    manifest = await readManifest(modelDir);
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }
  for (const f of manifest.files) {
    try {
      await fsp.access(path.join(modelDir, f.path));
    } catch {
      return { ok: false, reason: `fichier du modèle manquant : ${f.path}` };
    }
  }
  return { ok: true, manifest };
}

export function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(file);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/** Hache chaque fichier listé et compare à l'empreinte du manifeste. Renvoie l'empreinte des poids (le premier fichier .onnx). */
/**
 * Vérifie chaque fichier listé : présence, puis SHA-256 s'il est épinglé. Une empreinte `null` n'est pas comparée (développement
 * seulement) : un avertissement est émis, et l'empreinte réelle sert quand même à identifier le moteur.
 * Renvoie le SHA-256 des poids (le premier fichier .onnx).
 */
export async function verifyModelFiles(
  modelDir: string,
  manifest: EmbedModelManifest,
  onWarning: (message: string) => void = () => {},
): Promise<string> {
  let weights: string | undefined;
  let first: string | undefined;
  for (const f of manifest.files) {
    const full = path.join(modelDir, f.path);
    try {
      await fsp.access(full);
    } catch {
      throw new MAREmbeddingsError(`modèle local incomplet : fichier manquant ${f.path}`, 'model-files-missing', { path: f.path });
    }
    const actual = await sha256File(full);
    if (f.sha256 === null) {
      onWarning(`SHA-256 non épinglé pour ${f.path} : vérification ignorée (à épingler avant un build livré).`);
    } else if (actual !== f.sha256) {
      throw new MAREmbeddingsError(`fichier du modèle local altéré ou modifié : ${f.path}. Réinstallez l’application.`, 'model-changed', { path: f.path });
    }
    first ??= actual;
    if (weights === undefined && f.path.endsWith('.onnx')) weights = actual;
  }
  return weights ?? first ?? '';
}

/** Extracteur : reçoit des textes déjà préfixés, renvoie un tenseur (ou des lignes) de vecteurs normalisés. */
export type FeatureExtractor = (inputs: string[], options: { pooling: 'mean'; normalize: true }) => Promise<unknown>;
export type ExtractorLoader = (modelDir: string, manifest: EmbedModelManifest) => Promise<FeatureExtractor>;

/**
 * Périphérique du moteur : « cpu » par défaut. Le build Node de @huggingface/transformers n'accepte que « cpu » ou « cuda » ;
 * « wasm » y est refusé (« Unsupported device »), ce qui faisait échouer le chargement là où ce chargeur tourne.
 * `MAR_EMBED_DEVICE` le remplace. Sur Android (Node mobile), « cpu » charge le binaire natif onnxruntime-node, absent de
 * l'APK : ce chemin n'est pas vérifié, il reste à traiter avant toute promesse de recherche sémantique sur téléphone.
 */
export function embedDevice(env: NodeJS.ProcessEnv = process.env): string {
  return env.MAR_EMBED_DEVICE || 'cpu';
}

/** Chargeur par défaut : @huggingface/transformers, hors ligne (aucun téléchargement, seul le dossier local est lu). */
export const loadWithTransformers: ExtractorLoader = async (modelDir, manifest) => {
  const spec: string = '@huggingface/transformers';
  let lib: { pipeline: (task: string, model: string, options: Record<string, unknown>) => Promise<FeatureExtractor>; env: Record<string, unknown> };
  try {
    lib = (await import(spec)) as typeof lib;
  } catch {
    throw new MAREmbeddingsError("Le moteur local (@huggingface/transformers) n'est pas installé dans cette version de l'application.", 'engine-unavailable');
  }
  lib.env.allowRemoteModels = false;
  lib.env.allowLocalModels = true;
  lib.env.useBrowserCache = false;
  lib.env.localModelPath = path.dirname(modelDir) + path.sep;
  const device = embedDevice();
  try {
    return await lib.pipeline('feature-extraction', path.basename(modelDir), {
      dtype: manifest.dtype,
      local_files_only: true,
      device,
    });
  } catch (err) {
    throw new MAREmbeddingsError(`Le moteur local n’a pas pu démarrer sur cet appareil : ${(err as Error).message}`, 'load-failed');
  }
};

export interface MAREmbeddingsOnnxOptions {
  /** Dossier du modèle (celui qui contient manifest.json). */
  modelDir: string;
  /** Chargeur du moteur. Défaut : loadWithTransformers. Les tests le remplacent. */
  loader?: ExtractorLoader;
  /** Avertissements (SHA non épinglé...). Défaut : console.warn. */
  onWarning?: (message: string) => void;
}

interface Prepared {
  manifest: EmbedModelManifest;
  weightsSha256: string;
  run: FeatureExtractor;
}

function toRows(result: unknown): unknown[] {
  const withList = result as { tolist?: () => unknown } | null;
  const data = typeof withList?.tolist === 'function' ? withList.tolist() : result;
  if (!Array.isArray(data)) throw new MAREmbeddingsError('sortie du moteur local inattendue', 'bad-response');
  return data;
}

export class MAREmbeddingsOnnx implements MAREmbeddings {
  public readonly backend = 'onnx' as const;
  private readonly modelDir: string;
  private readonly loader: ExtractorLoader;
  private readonly onWarning: (message: string) => void;
  private prepared?: Promise<Prepared>;

  constructor(options: MAREmbeddingsOnnxOptions) {
    this.modelDir = options.modelDir;
    this.loader = options.loader ?? loadWithTransformers;
    this.onWarning = options.onWarning ?? ((message) => console.warn(`[mar] ${message}`));
  }

  /** Nom du modèle, déduit du nom du dossier (le manifeste n'est lu qu'au premier calcul : ce getter reste synchrone). */
  get model(): string {
    return path.basename(this.modelDir);
  }

  /** Vérifie les fichiers une seule fois puis charge le moteur. Un échec n'est pas gardé : la fois suivante réessaie. */
  private ensure(): Promise<Prepared> {
    if (this.prepared === undefined) {
      const attempt = (async (): Promise<Prepared> => {
        const manifest = await readManifest(this.modelDir);
        const weightsSha256 = await verifyModelFiles(this.modelDir, manifest, this.onWarning);
        const run = await this.loader(this.modelDir, manifest);
        return { manifest, weightsSha256, run };
      })();
      this.prepared = attempt;
      attempt.catch(() => {
        if (this.prepared === attempt) this.prepared = undefined;
      });
    }
    return this.prepared;
  }

  public async describe(): Promise<EmbeddingFingerprint> {
    const { manifest, weightsSha256 } = await this.ensure();
    await this.embedBatch(['test'], 'passage'); // vérifie que le moteur produit bien des vecteurs de la bonne taille
    return {
      fingerprint: `onnx:${manifest.model}:${manifest.dimensions}:${weightsSha256.slice(0, 16)}`,
      backend: 'onnx',
      model: manifest.model,
      dimensions: manifest.dimensions,
      sha256: weightsSha256,
    };
  }

  public async embed(text: string, role: EmbeddingRole = 'passage'): Promise<number[]> {
    const [vector] = await this.embedBatch([text], role);
    return vector;
  }

  public async embedBatch(texts: readonly string[], role: EmbeddingRole = 'passage'): Promise<number[][]> {
    if (texts.length === 0) return [];
    if (texts.some((t) => typeof t !== 'string' || t.trim() === '')) throw new MAREmbeddingsError('texte vide : rien à vectoriser', 'empty-text');
    const { manifest, run } = await this.ensure();
    const prefix = manifest.prefixes?.[role] ?? '';
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += MAX_BATCH) {
      const batch = texts.slice(i, i + MAX_BATCH).map((t) => prefix + t);
      const rows = toRows(await run(batch, { pooling: 'mean', normalize: true }));
      if (rows.length !== batch.length) throw new MAREmbeddingsError('le moteur local n’a pas renvoyé un vecteur par passage', 'bad-response');
      for (const row of rows) {
        const vector = assertVector(row, 'sortie du moteur local');
        if (vector.length !== manifest.dimensions) {
          throw new MAREmbeddingsError(`dimension inattendue : ${vector.length} au lieu de ${manifest.dimensions}`, 'bad-response');
        }
        out.push(vector);
      }
    }
    return out;
  }
}
