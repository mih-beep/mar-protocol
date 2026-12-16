/**
 * Adaptateur llama.cpp (llama-server), direct, sans Ollama.
 *
 * - `chat` : même patron que MAROllama (fenêtre `windowSize`, `select`, RAG, scellement du tour, échec propre), via POST /v1/chat/completions.
 * - Cache KV : implémente `MARKVEngine` avec les slots de llama-server (`POST /slots/{id}?action=save|restore`), qui appellent
 *   `llama_state_seq_save_file` / `llama_state_seq_load_file`. Les octets du fichier de slot sont emballés tels quels dans l'enveloppe MAR.
 *
 * NON VALIDÉ contre un vrai llama-server : testé contre un faux serveur au niveau protocole. Prérequis serveur :
 * `llama-server --slot-save-path <dossier>` ; `slotPath` doit être ce même dossier, lisible et inscriptible d'ici.
 * Seules les sources texte sont prises en charge pour la capture ; les médias demandent la voie multimodale du serveur (non câblée).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { MAROllama, MAROllamaError, type MAROllamaOptions } from './mar-ollama.js';
import { MARContentStore } from '../content-store.js';
import type { MARStore } from '../store.js';
import { marSha256File, type MARKVEngine, type MARKVSourceInput, type MARKVState, type MARModelInfo, type MARRuntimeConfig } from '../kvcache.js';

export interface MARLlamaCppOptions<S extends MARStore = MARContentStore> extends Omit<MAROllamaOptions<S>, 'baseUrl' | 'model' | 'ollamaOptions' | 'kvEngine'> {
  /** Ex. http://127.0.0.1:8080 (défaut). */
  baseUrl?: string;
  /** Nom affiché (informationnel : llama-server sert le modèle qu'il a chargé). */
  model?: string;
  /** SHA-256 du GGUF, ou chemin du GGUF (haché en flux, une fois). Obligatoire pour toute opération KV. */
  weightsSha256?: string;
  modelPath?: string;
  /** Template de chat. Défaut : lu dans GET /props. */
  chatTemplate?: string;
  /** Version de llama.cpp. Défaut : `build_info` de GET /props. */
  engineVersion?: string;
  /** Dossier `--slot-save-path` du serveur. */
  slotPath?: string;
  slot?: number;
  /** Paramètres d'échantillonnage transmis tels quels (temperature, seed…). */
  samplingOptions?: Record<string, unknown>;
  /**
   * Configuration d'exécution, déclarée par vous : MAR ne la relit pas fiablement du serveur (sauf la longueur de contexte,
   * lue sur GET /props). Un écart entre ce que vous déclarez et ce que le serveur fait rend le cache invalide sans le détecter.
   */
  /** Longueur de contexte. Défaut : `default_generation_settings.n_ctx` de GET /props. Si les deux existent, ils doivent être égaux. */
  contextLength?: number;
  /** Mise à l'échelle RoPE passée au serveur. Défaut : « none ». */
  ropeScaling?: string;
  /** Adaptateurs LoRA chargés au serveur. Défaut : aucun. */
  loras?: { id: string; sha256: string; scale?: number }[];
  /** Format du cache KV passé au serveur (`--cache-type-k/v`). Défaut : « f16/f16 ». */
  kvCacheType?: string;
  /** Autres options de lancement qui changent les octets produits. Défaut : aucune. */
  runtimeOptions?: Record<string, string | number | boolean | null>;
}

export class MARLlamaCpp<S extends MARStore = MARContentStore> extends MAROllama<S> implements MARKVEngine {
  readonly engine = 'llama.cpp';
  private readonly o: MARLlamaCppOptions<S>;
  private props?: Record<string, unknown>;
  private weights?: string;
  private readonly slot: number;

  constructor(options: MARLlamaCppOptions<S> = {}) {
    const o = { ...options, baseUrl: options.baseUrl ?? 'http://127.0.0.1:8080', model: options.model ?? 'llama.cpp' };
    super({ ...o, kvEngine: undefined, captureKVCache: false } as MAROllamaOptions<S>);
    this.o = o; this.slot = options.slot ?? 0;
    // la capture à l'ingestion utilise cet objet comme moteur KV
    if (options.captureKVCache && (!options.kvStore || !options.slotPath)) throw new MAROllamaError('`captureKVCache` demande `kvStore` et `slotPath` (le --slot-save-path de llama-server)');
    this.captureKV = options.captureKVCache === true; this.kvEngine = this; this.kvStore = options.kvStore;
  }

  private async http(method: 'GET' | 'POST', url: string, body?: unknown): Promise<Record<string, unknown>> {
    let res: Response;
    try {
      res = await this.doFetch(`${this.baseUrl}${url}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (err) { throw new MAROllamaError(`llama-server injoignable sur ${this.baseUrl} (${(err as Error).message})`); }
    if (!res.ok) throw new MAROllamaError(`llama-server ${url} : HTTP ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
    try { return (await res.json()) as Record<string, unknown>; } catch { throw new MAROllamaError(`llama-server ${url} : réponse illisible`); }
  }
  private async loadProps(): Promise<Record<string, unknown>> { return (this.props ??= await this.http('GET', '/props')); }

  // --- chat ---
  protected override async callEngine(messages: { role: string; content: string }[]) {
    const j = await this.http('POST', '/v1/chat/completions', { messages, stream: false, cache_prompt: true, id_slot: this.slot, ...(this.o.samplingOptions ?? {}) });
    const text = (j as { choices?: { message?: { content?: unknown } }[] }).choices?.[0]?.message?.content;
    if (typeof text !== 'string') throw new MAROllamaError('réponse de llama-server inattendue : choices[0].message.content absent');
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
    const u = (j as { usage?: Record<string, unknown>; timings?: Record<string, unknown> }).usage ?? {};
    const t = (j as { timings?: Record<string, unknown> }).timings ?? {};
    return { text, promptTokens: num(u.prompt_tokens), completionTokens: num(u.completion_tokens), promptEvaluatedTokens: num(t.prompt_n) };
  }

  // --- MARKVEngine ---
  async engineVersion(): Promise<string> {
    if (this.o.engineVersion) return this.o.engineVersion;
    const b = (await this.loadProps()).build_info;
    if (typeof b !== 'string' || !b) throw new MAROllamaError("version de llama.cpp inconnue : passez `engineVersion` (le cache KV est lié à cette version)");
    return b;
  }
  async modelInfo(): Promise<MARModelInfo> {
    if (!this.weights) this.weights = this.o.weightsSha256 ?? (this.o.modelPath ? marSha256File(this.o.modelPath) : undefined);
    if (!this.weights) throw new MAROllamaError('empreinte de modèle impossible : passez `weightsSha256` ou `modelPath` (le nom ne suffit pas)');
    const tpl = this.o.chatTemplate ?? (await this.loadProps()).chat_template;
    if (typeof tpl !== 'string') throw new MAROllamaError("template de chat introuvable : passez `chatTemplate` (GET /props n'en a pas donné)");
    return { weightsSha256: this.weights, chatTemplate: tpl, prefix: this.system ?? '' };
  }
  private slotFile(): { name: string; file: string } {
    if (!this.o.slotPath) throw new MAROllamaError('`slotPath` (--slot-save-path du serveur) est obligatoire pour le cache KV');
    const name = `mar-${crypto.randomBytes(6).toString('hex')}.bin`;
    return { name, file: path.join(this.o.slotPath, name) };
  }
  /** Fait lire le texte au modèle (n_predict 0), sauvegarde le slot (`llama_state_seq_save_file`) et renvoie ses octets inchangés. */
  async prefill(source: MARKVSourceInput): Promise<MARKVState> {
    if (source.kind !== 'text') throw new MAROllamaError('MARLlamaCpp : seules les sources texte sont prises en charge pour le cache KV');
    // le préfixe fait partie de l'empreinte : il doit être celui que le serveur a réellement mis en cache
    const prompt = (this.system ? this.system + '\n' : '') + source.text;
    const r = await this.http('POST', '/completion', { prompt, n_predict: 0, cache_prompt: true, id_slot: this.slot });
    const tokens = Number(r.tokens_evaluated ?? r.tokens_cached ?? 0);
    const { name, file } = this.slotFile();
    await this.http('POST', `/slots/${this.slot}?action=save`, { filename: name });
    const blob = fs.readFileSync(file); fs.rmSync(file, { force: true });
    return { engine: this.engine, engineVersion: await this.engineVersion(), tokens: Number.isSafeInteger(tokens) ? tokens : 0, blob };
  }
  /** Écrit les octets vérifiés dans le dossier des slots puis demande `llama_state_seq_load_file`. Le serveur peut refuser : MAR recalcule. */
  async loadState(state: MARKVState): Promise<void> {
    const { name, file } = this.slotFile();
    fs.writeFileSync(file, state.blob, { mode: 0o600 });
    try { await this.http('POST', `/slots/${this.slot}?action=restore`, { filename: name }); } finally { fs.rmSync(file, { force: true }); }
  }
  /** Configuration d'exécution : contexte lu sur le serveur (et vérifié contre la déclaration), le reste déclaré. */
  async runtimeConfig(): Promise<MARRuntimeConfig> {
    const served = ((await this.loadProps()).default_generation_settings as { n_ctx?: unknown } | undefined)?.n_ctx;
    const declared = this.o.contextLength;
    if (declared !== undefined && served !== undefined && declared !== served) throw new MAROllamaError(`longueur de contexte déclarée (${declared}) différente de celle du serveur (${String(served)}) : le cache KV serait invalide`);
    const contextLength = declared ?? served;
    if (!Number.isSafeInteger(contextLength) || (contextLength as number) <= 0) throw new MAROllamaError('longueur de contexte inconnue : passez `contextLength` (GET /props n\'en a pas donné)');
    return {
      contextLength: contextLength as number,
      ropeScaling: this.o.ropeScaling ?? 'none',
      loras: (this.o.loras ?? []).map((l) => ({ id: l.id, sha256: l.sha256, scale: l.scale ?? 1 })),
      kvFormat: this.o.kvCacheType ?? 'f16/f16',
      options: { ...(this.o.runtimeOptions ?? {}) },
    };
  }
  /** Remise à zéro du slot par `POST /slots/{id}?action=erase` (non testé sur un vrai llama-server). Levée si le serveur refuse. */
  async resetState(): Promise<void> {
    let res: Response;
    try { res = await this.doFetch(`${this.baseUrl}/slots/${this.slot}?action=erase`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(this.timeoutMs) }); }
    catch (err) { throw new MAROllamaError(`llama-server injoignable pour la remise à zéro du slot (${(err as Error).message})`); }
    if (!res.ok) throw new MAROllamaError(`llama-server /slots/${this.slot}?action=erase : HTTP ${res.status}`);
  }

}
