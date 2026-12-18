/**
 * Embeddings (vecteurs de sens) pour le RAG sémantique. Une interface, deux adaptateurs :
 *  - Ollama (`embeddings-ollama.ts`) : un serveur joignable sur le réseau, rien à installer dans l'application ;
 *  - ONNX local (`embeddings-onnx.ts`) : le modèle est dans l'application, sans aucun réseau.
 *
 * Un vecteur ne sert qu'à retrouver des passages. Il ne prouve rien : chaque passage remonté est ensuite revérifié contre
 * le contenu scellé (voir `rag-semantic.ts`).
 */

/** « query » : la question de la personne. « passage » : un extrait de la mémoire. Certains modèles attendent un préfixe différent. */
export type EmbeddingRole = 'query' | 'passage';

/** Empreinte d'un moteur d'embeddings. Deux index dont l'empreinte diffère ne sont pas comparables. */
export interface EmbeddingFingerprint {
  /** Forme lisible et stable : « ollama:nomic-embed-text:768 » ou « onnx:multilingual-e5-small:384:9f2c… ». */
  fingerprint: string;
  backend: EmbeddingBackend;
  model: string;
  dimensions: number;
  /** SHA-256 des poids du modèle (local). Absent pour Ollama : son nom de modèle n'est pas un hachage. */
  sha256?: string;
}

export type EmbeddingBackend = 'ollama' | 'onnx';

export interface MAREmbeddings {
  readonly backend: EmbeddingBackend;
  readonly model: string;
  /**
   * Vérifie que le moteur répond (ou que le modèle est présent et intact) et renvoie son empreinte. Les dimensions sont lues
   * sur une vraie réponse, puis gardées : c'est pourquoi l'empreinte n'existe qu'après cet appel.
   */
  describe(): Promise<EmbeddingFingerprint>;
  embed(text: string, role?: EmbeddingRole): Promise<number[]>;
  embedBatch(texts: readonly string[], role?: EmbeddingRole): Promise<number[][]>;
}

export type MAREmbeddingsErrorCode =
  | 'bad-url'
  | 'unreachable'
  | 'timeout'
  | 'model-missing'
  | 'http'
  | 'bad-response'
  | 'empty-text'
  | 'model-files-missing'
  | 'model-not-bundled'
  | 'model-changed'
  | 'engine-unavailable'
  | 'load-failed';

/** Erreur d'embeddings : `code` est stable (l'interface le traduit), `message` est le texte de repli en français. */
export class MAREmbeddingsError extends Error {
  constructor(
    message: string,
    public readonly code: MAREmbeddingsErrorCode,
    public readonly params?: Record<string, string>,
  ) {
    super(message);
    this.name = 'MAREmbeddingsError';
  }
}

/** Similarité cosinus de deux vecteurs de même dimension. Vecteur nul : 0 (pas de division par zéro). */
export function cosine(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length) throw new MAREmbeddingsError(`dimensions différentes (${a.length} et ${b.length})`, 'bad-response');
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** Vérifie qu'une réponse est bien un vecteur de nombres finis, non vide. */
export function assertVector(value: unknown, what: string): number[] {
  if (!Array.isArray(value) || value.length === 0 || !value.every((x) => typeof x === 'number' && Number.isFinite(x))) {
    throw new MAREmbeddingsError(`réponse d'embeddings inattendue (${what})`, 'bad-response');
  }
  return value as number[];
}

/**
 * Préfixes de tâche de certains modèles Ollama. Sans eux, la qualité baisse nettement pour ces modèles. Les valeurs suivent
 * leurs fiches publiques : à vérifier si vous changez de modèle. Les autres modèles n'en reçoivent aucun.
 */
export function ollamaPrefix(model: string, role: EmbeddingRole): string {
  const name = model.toLowerCase();
  if (name.startsWith('nomic-embed-text')) return role === 'query' ? 'search_query: ' : 'search_document: ';
  if (name.startsWith('mxbai-embed-large') && role === 'query') return 'Represent this sentence for searching relevant passages: ';
  return '';
}
