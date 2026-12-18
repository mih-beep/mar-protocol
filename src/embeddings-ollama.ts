/**
 * Adaptateur Ollama pour les embeddings : `POST {url}/api/embeddings` avec `{ model, prompt }`, réponse `{ embedding: number[] }`.
 *
 *   const emb = new MAREmbeddingsOllama({ url: 'http://127.0.0.1:11434', model: 'nomic-embed-text' });
 *   const { fingerprint } = await emb.describe(); // « ollama:nomic-embed-text:768 »
 *
 * Un lot est traité une requête après l'autre : l'endpoint de lot récent (/api/embed) n'est pas utilisé, pour rester compatible
 * avec les versions plus anciennes d'Ollama. Une adresse terminée par /v1 (celle de l'API de chat) est acceptée telle quelle.
 */
import { MAREmbeddingsError, assertVector, ollamaPrefix, type EmbeddingFingerprint, type EmbeddingRole, type MAREmbeddings } from './embeddings.js';

export interface MAREmbeddingsOllamaOptions {
  /** Adresse du serveur Ollama, par exemple http://127.0.0.1:11434 (ou …/v1). */
  url: string;
  /** Modèle d'embeddings installé sur Ollama, par exemple nomic-embed-text. */
  model: string;
  /** Délai maximal par requête, en millisecondes. Défaut : 30 000. */
  timeoutMs?: number;
  /** Fonction fetch injectable (tests). Défaut : fetch global. */
  fetch?: typeof fetch;
}

/** Accepte http(s) uniquement, sans identifiants dans l'adresse, et retire le suffixe /v1 et les barres finales. */
export function normalizeOllamaUrl(input: string): string {
  let u: URL;
  try {
    u = new URL(input.trim());
  } catch {
    throw new MAREmbeddingsError(`adresse Ollama invalide : ${input.trim()}`, 'bad-url', { url: input.trim() });
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new MAREmbeddingsError('l’adresse Ollama doit commencer par http:// ou https://', 'bad-url', { url: input.trim() });
  if (u.username || u.password) throw new MAREmbeddingsError('ne mettez pas d’identifiants dans l’adresse Ollama', 'bad-url', { url: input.trim() });
  const path = u.pathname.replace(/\/+$/, '').replace(/\/v1$/, '');
  return `${u.origin}${path}`;
}

export class MAREmbeddingsOllama implements MAREmbeddings {
  public readonly backend = 'ollama' as const;
  public readonly model: string;
  private readonly base: string;
  private readonly timeoutMs: number;
  private readonly doFetch: typeof fetch;
  private dims: number | undefined;

  constructor(options: MAREmbeddingsOllamaOptions) {
    this.base = normalizeOllamaUrl(options.url);
    if (typeof options.model !== 'string' || options.model.trim() === '' || options.model.length > 200) {
      throw new MAREmbeddingsError('nom de modèle d’embeddings invalide', 'model-missing', { model: String(options.model) });
    }
    this.model = options.model.trim();
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.doFetch = options.fetch ?? fetch;
  }

  public async describe(): Promise<EmbeddingFingerprint> {
    const vector = await this.embed('test', 'passage');
    return { fingerprint: `ollama:${this.model}:${vector.length}`, backend: 'ollama', model: this.model, dimensions: vector.length };
  }

  public async embed(text: string, role: EmbeddingRole = 'passage'): Promise<number[]> {
    if (typeof text !== 'string' || text.trim() === '') throw new MAREmbeddingsError('texte vide : rien à vectoriser', 'empty-text');
    const vector = assertVector(await this.request(ollamaPrefix(this.model, role) + text), 'champ embedding absent ou invalide');
    if (this.dims === undefined) this.dims = vector.length;
    else if (vector.length !== this.dims) {
      throw new MAREmbeddingsError(`dimension inattendue : ${vector.length} au lieu de ${this.dims} (le modèle a changé ?)`, 'bad-response', { dimensions: String(vector.length) });
    }
    return vector;
  }

  public async embedBatch(texts: readonly string[], role: EmbeddingRole = 'passage'): Promise<number[][]> {
    const out: number[][] = [];
    for (const text of texts) out.push(await this.embed(text, role));
    return out;
  }

  private async request(prompt: string): Promise<unknown> {
    let res: Response;
    try {
      res = await this.doFetch(`${this.base}/api/embeddings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: this.model, prompt }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const name = (err as { name?: string }).name;
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw new MAREmbeddingsError(`Ollama n’a pas répondu dans le délai (${this.timeoutMs} ms).`, 'timeout', { ms: String(this.timeoutMs) });
      }
      throw new MAREmbeddingsError(`Ollama injoignable à ${this.base}. Vérifiez qu’il tourne et que l’adresse est la bonne.`, 'unreachable', { url: this.base });
    }
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      if (res.status === 404 || /not found/i.test(detail)) {
        throw new MAREmbeddingsError(`Le modèle « ${this.model} » n’est pas installé sur Ollama. Lancez : ollama pull ${this.model}`, 'model-missing', { model: this.model });
      }
      throw new MAREmbeddingsError(`Ollama a répondu une erreur (HTTP ${res.status}).`, 'http', { status: String(res.status) });
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new MAREmbeddingsError('Ollama a répondu quelque chose qui n’est pas du JSON.', 'bad-response');
    }
    return (body as { embedding?: unknown } | null)?.embedding;
  }
}
