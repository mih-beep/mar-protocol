/**
 * Adaptateur vLLM (API HTTP compatible OpenAI), SANS cache KV.
 *
 * vLLM gère son KV en blocs paginés (PagedAttention) dans la mémoire GPU, sans équivalent de `llama_state_seq_save_file` : MAR ne
 * capture ni ne réinjecte de cache KV avec vLLM. Ce n'est pas promis : voir docs/KVCACHE.md. Le mémoire scellée, le RAG et `windowSize`
 * fonctionnent comme avec les autres adaptateurs. (vLLM a son propre « prefix caching » côté serveur : il est indépendant de MAR.)
 */
import { MAROllama, MAROllamaError, type MAROllamaOptions } from './mar-ollama.js';
import { MARContentStore } from '../content-store.js';
import type { MARStore } from '../store.js';

export interface MARVLLMOptions<S extends MARStore = MARContentStore> extends Omit<MAROllamaOptions<S>, 'baseUrl' | 'ollamaOptions' | 'captureKVCache' | 'kvEngine' | 'kvStore'> {
  /** Ex. http://127.0.0.1:8000 (défaut). `model` est obligatoire : c'est le nom servi par vLLM. */
  baseUrl?: string;
  /** Clé de l'API (vLLM `--api-key`), si le serveur en exige une. */
  apiKey?: string;
  samplingOptions?: Record<string, unknown>;
}

export class MARVLLM<S extends MARStore = MARContentStore> extends MAROllama<S> {
  private readonly vopts: MARVLLMOptions<S>;
  constructor(options: MARVLLMOptions<S>) {
    super({ ...options, baseUrl: options.baseUrl ?? 'http://127.0.0.1:8000' } as MAROllamaOptions<S>);
    this.vopts = options;
  }
  protected override async callEngine(messages: { role: string; content: string }[]) {
    let res: Response;
    try {
      res = await this.doFetch(`${this.baseUrl}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', ...(this.vopts.apiKey ? { authorization: `Bearer ${this.vopts.apiKey}` } : {}) }, body: JSON.stringify({ model: this.model, messages, stream: false, ...(this.vopts.samplingOptions ?? {}) }), signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (err) { throw new MAROllamaError(`vLLM injoignable sur ${this.baseUrl} (${(err as Error).message})`); }
    if (!res.ok) throw new MAROllamaError(`vLLM a répondu HTTP ${res.status} : ${(await res.text().catch(() => '')).slice(0, 300)}`);
    let j: { choices?: { message?: { content?: unknown } }[]; usage?: { prompt_tokens?: number; completion_tokens?: number } };
    try { j = await res.json() as typeof j; } catch { throw new MAROllamaError('réponse de vLLM illisible (JSON invalide)'); }
    const text = j.choices?.[0]?.message?.content;
    if (typeof text !== 'string') throw new MAROllamaError('réponse de vLLM inattendue : choices[0].message.content absent');
    return { text, promptTokens: j.usage?.prompt_tokens, completionTokens: j.usage?.completion_tokens };
  }
}
