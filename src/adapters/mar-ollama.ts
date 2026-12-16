/**
 * Adaptateur de référence pour Ollama (API native, POST /api/chat).
 *
 * Rôle : relier la mémoire vérifiable de MAR à UN moteur d'inférence réel, sans rien ajouter au noyau.
 * À chaque tour : relit l'historique VÉRIFIÉ, en sélectionne une partie bornée, appelle Ollama, puis scelle
 * le message de l'utilisateur et la réponse dans un seul checkpoint.
 *
 * Ce que cet adaptateur fait :
 *  - l'historique envoyé au modèle est relu et revérifié (chaîne + racines Merkle) avant chaque appel ;
 *  - le rôle de chaque message (user/assistant) est SCELLÉ avec lui : le modifier est détecté ;
 *  - un appel Ollama qui échoue ne change rien : aucun message n'est scellé ni laissé en attente ;
 *  - zéro dépendance : `fetch` natif (Node 20+).
 * Ce qu'il ne fait pas :
 *  - il ne choisit pas la pertinence : la sélection est « les derniers messages qui tiennent dans le budget »
 *    (remplaçable via `select`). Brancher un RAG ou un routeur se fait à cet endroit ;
 *  - il ne persiste rien : appelez MARStorage avec `adapter.store.exportState()` après un tour (voir examples/ollama-chat.ts) ;
 *  - le budget est une ESTIMATION (octets / 4) ; les tokens réels de prefill sont rapportés par Ollama dans la réponse ;
 *  - il ne couvre que l'API native d'Ollama. llama.cpp (llama-server) n'est pas pris en charge ici.
 */
import { MARAgent } from './mar-agent.js';
import { MARContentStore } from '../content-store.js';
import { marSyncTab, type MARStore } from '../store.js';
import { MARDocumentIngester, MAR_DEFAULT_LIBRARY, type MARIngestResult } from '../ingest.js';
import type { MARCheckpoint } from '../mar-core.js';
import * as fs from 'node:fs';
import { marSuggestWindow } from '../autowindow.js';
import { marKvCapture, type MARKVEngine, type MARKVStore } from '../kvcache.js';
import {
  MARRagError, MAR_DEFAULT_WINDOW, assertWindowSize, checkWindowSize, marBuildContext,
  type MARHardware, type MAR_RAG_Interface, type MARRagReport
} from '../rag.js';

export type MAROllamaRole = 'user' | 'assistant';

export interface MAROllamaMessage {
  role: MAROllamaRole;
  content: string;
}

export class MAROllamaError extends Error {
  constructor(message: string) {
    super(`[MAR-Ollama] ${message}`);
    this.name = 'MAROllamaError';
  }
}

/** Ce qu'un tour a réellement envoyé et reçu : de quoi tenir un journal des tours (Glass Box). */
export interface MAROllamaTurnEvent {
  tabId: string; userText: string;
  /** Messages envoyés au moteur, dans l'ordre (système, contexte reconstruit, question). */
  sent: { role: string; content: string }[];
  /** Nombre de messages de contexte (hors système et question). */
  contextCount: number;
  windowSize: number; reply: string;
  checkpoint: MARCheckpoint; parentHash: string | null;
  rag?: { returned: number; verified: number; unverified: number; rejected: number };
  model: string;
}
export interface MAROllamaOptions<S extends MARStore = MARContentStore> {
  /** Nom du modèle Ollama (ex. « llama3.2 »). Obligatoire. */
  model: string;
  /** Adresse d'Ollama. Défaut : http://localhost:11434 */
  baseUrl?: string;
  /** Budget de contexte, en tokens estimés (octets / 4). Ancien nom de `windowSize` ; défaut : 4000 si aucun des deux n'est donné. */
  budgetTokens?: number;
  /**
   * « Curseur de tokens » : taille de la fenêtre active envoyée au modèle (estimation octets / 4). Défaut : 4000.
   * Validée (entier entre 256 et 10 000 000) et comparée à la mémoire de la machine : voir `onWarning`.
   * Si vous le donnez, `num_ctx` est transmis à Ollama (fenêtre + marge de réponse) sauf si vous l'avez fixé vous-même ;
   * sans cela Ollama tronque silencieusement au contexte par défaut du modèle.
   */
  windowSize?: number;
  /** Matériel connu, pour affiner l'avertissement de saturation (RAM totale/libre, taille du modèle, KV cache par token). */
  hardware?: MARHardware;
  /** Reçoit les avertissements de saturation mémoire. Défaut : console.warn. */
  onWarning?: (message: string) => void;
  /**
   * Moteur de recherche branché (voir MAR_RAG_Interface). Sans lui : sélection par défaut (derniers messages dans la fenêtre).
   * Avec lui, à chaque tour : les `recentMessages` derniers messages sont gardés, le RAG reçoit le reste du budget,
   * et ses passages sont vérifiés contre le contenu scellé avant d'être envoyés.
   */
  rag?: MAR_RAG_Interface;
  /** Avec un RAG : nombre de derniers messages toujours gardés (continuité de la conversation). Défaut : 2. */
  recentMessages?: number;
  /** Avec un RAG : accepter les passages sans référence (non vérifiables). Défaut : false, ils sont écartés. */
  allowUnverifiedRag?: boolean;
  /** Onglets de documents (voir MARDocumentIngester) que cet agent peut citer. Sans cette liste, aucun autre onglet n'est citable. */
  libraries?: readonly string[];
  /** Agent partagé (par exemple un seul pour tout le serveur) : évite de rétablir l'onglet à chaque instance. Il doit sceller dans `store`. */
  agent?: MARAgent;
  /** Mode Auto-Intelligent : propose la fenêtre de chaque tour selon la tâche (voir `marSuggestWindow`). Un `windowSize` explicite l'emporte : il désactive la proposition. */
  autoWindow?: boolean;
  /** Appelé après chaque tour scellé (une exception n'interrompt pas le tour : elle est signalée par `onWarning`). */
  onTurn?: (event: MAROllamaTurnEvent) => void;
  /** Marge de tokens laissée à la réponse quand `num_ctx` est fixé automatiquement. Défaut : 1024. */
  replyReserveTokens?: number;
  /** Message système envoyé à chaque appel. Il n'est pas scellé : il appartient à la configuration, pas à la mémoire. */
  system?: string;
  /** Options du moteur transmises telles quelles (temperature, num_ctx...). */
  ollamaOptions?: Record<string, unknown>;
  /** Délai maximal d'un appel, en ms. Défaut : 120000. */
  timeoutMs?: number;
  /** Store existant (par exemple après `importState`) : permet de reprendre une session. */
  store?: S;
  /** Remplace la sélection par défaut (les derniers messages dans le budget). Reçoit l'historique vérifié. */
  select?: (history: readonly MAROllamaMessage[], budgetTokens: number) => MAROllamaMessage[];
  /** Pour les tests ou un proxy : remplace `fetch`. */
  fetch?: typeof fetch;
  /**
   * Capture du cache KV à l'ingestion (MAR v3). L'API d'Ollama n'expose PAS l'état interne du modèle : il faut un moteur qui le fait
   * (`kvEngine`, par exemple `MARLlamaServerKV`) et un dossier de caches (`kvStore`). Sans les deux, `captureKVCache` lève à la construction.
   * Seuls les fichiers texte (.txt, .md) sont capturés. Une capture qui échoue n'empêche jamais l'ingestion : voir `lastKVError`.
   */
  captureKVCache?: boolean;
  kvEngine?: MARKVEngine;
  kvStore?: MARKVStore;
}

export interface MAROllamaTurn {
  text: string;
  checkpoint: MARCheckpoint;
  /** Tokens du prompt, tels que mesurés par Ollama (undefined si non rapportés). */
  promptTokens?: number;
  completionTokens?: number;
  /** Tokens réellement prefillés (llama.cpp : `timings.prompt_n`). Tombe à quelques tokens si le cache KV a été réinjecté. */
  promptEvaluatedTokens?: number;
  /** Messages envoyés au modèle / messages en mémoire avant ce tour. */
  contextMessages: number;
  totalMessages: number;
  /** Présent seulement avec un RAG : ce qu'il a remonté et ce que MAR en a retenu après vérification. */
  rag?: MARRagReport;
}

export const estimateTokens = (s: string): number => Math.ceil(new TextEncoder().encode(s).length / 4);

/** Sélection par défaut : les derniers messages qui tiennent dans le budget ; le plus récent est toujours gardé. */
export function selectRecentWithinBudget(history: readonly MAROllamaMessage[], budgetTokens: number): MAROllamaMessage[] {
  const out: MAROllamaMessage[] = [];
  let used = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    const t = estimateTokens(history[i].content);
    if (used + t > budgetTokens && out.length > 0) break;
    out.unshift(history[i]);
    used += t;
  }
  return out;
}

/** Un message scellé = du JSON {role, content} : le rôle fait partie de ce que la preuve garantit. */
export function encodeMessage(m: MAROllamaMessage): string {
  return JSON.stringify({ role: m.role, content: m.content });
}

export function decodeMessage(sealed: string): MAROllamaMessage {
  let v: unknown;
  try {
    v = JSON.parse(sealed);
  } catch {
    throw new MAROllamaError('message scellé illisible (ce n\'est pas un message écrit par cet adaptateur)');
  }
  const r = v as { role?: unknown; content?: unknown };
  if (typeof v !== 'object' || v === null || (r.role !== 'user' && r.role !== 'assistant') || typeof r.content !== 'string') {
    throw new MAROllamaError('message scellé mal formé (rôle ou contenu invalide)');
  }
  return { role: r.role, content: r.content };
}

export class MAROllama<S extends MARStore = MARContentStore> {
  public readonly store: S;
  public readonly agent: MARAgent;
  protected readonly model: string;
  protected readonly baseUrl: string;
  private readonly budget: number;
  protected readonly system?: string;
  protected readonly ollamaOptions: Record<string, unknown>;
  protected readonly timeoutMs: number;
  private readonly select: (h: readonly MAROllamaMessage[], b: number) => MAROllamaMessage[];
  protected readonly doFetch: typeof fetch;
  private readonly rag?: MAR_RAG_Interface;
  private readonly recentMessages: number;
  private readonly allowUnverifiedRag: boolean;
  private readonly libraries: string[];
  public readonly windowSize: number;
  private readonly busy = new Set<string>();
  protected captureKV: boolean;
  protected kvEngine?: MARKVEngine;
  protected kvStore?: MARKVStore;
  /** Dernière erreur de capture KV (l'ingestion, elle, a réussi). */
  public lastKVError?: string;
  private readonly autoWin: boolean;
  private readonly warn: (m: string) => void;
  private readonly onTurn?: (event: MAROllamaTurnEvent) => void;
  /** Dernière fenêtre utilisée (utile en mode auto). */
  public lastWindow: number;
  /** Identifiants (SHA-256) des caches capturés par cette instance. */
  public readonly kvCaptured: string[] = [];

  constructor(options: MAROllamaOptions<S>) {
    if (typeof options?.model !== 'string' || options.model.length === 0) throw new MAROllamaError('`model` est obligatoire');
    this.model = options.model;
    this.baseUrl = (options.baseUrl ?? 'http://localhost:11434').replace(/\/+$/, '');
    if (options.windowSize !== undefined && options.budgetTokens !== undefined && options.windowSize !== options.budgetTokens) {
      throw new MAROllamaError('`windowSize` et `budgetTokens` désignent la même chose : donnez-en un seul');
    }
    this.budget = options.windowSize ?? options.budgetTokens ?? MAR_DEFAULT_WINDOW;
    if (!Number.isSafeInteger(this.budget) || this.budget <= 0) throw new MAROllamaError('`budgetTokens` doit être un entier positif');
    this.windowSize = this.budget;
    this.system = options.system;
    const explicit = options.windowSize !== undefined;
    if (explicit) {
      try { assertWindowSize(options.windowSize); } catch (err) { throw new MAROllamaError((err as MARRagError).message); }
      for (const w of checkWindowSize(options.windowSize!, options.hardware).warnings) (options.onWarning ?? ((m) => console.warn(`[MAR] ${m}`)))(w);
    }
    this.ollamaOptions = { ...(options.ollamaOptions ?? {}) };
    if (explicit && this.ollamaOptions.num_ctx === undefined) this.ollamaOptions.num_ctx = this.budget + (options.replyReserveTokens ?? 1024);
    this.onTurn = options.onTurn;
    this.warn = options.onWarning ?? ((m) => console.warn(`[MAR] ${m}`));
    this.autoWin = options.autoWindow === true && options.windowSize === undefined && options.budgetTokens === undefined;
    this.lastWindow = this.budget;
    this.captureKV = options.captureKVCache === true;
    this.kvEngine = options.kvEngine; this.kvStore = options.kvStore;
    if (this.captureKV && (!this.kvEngine || !this.kvStore)) throw new MAROllamaError('`captureKVCache` demande `kvEngine` et `kvStore` : Ollama seul n\'expose pas le cache KV');
    this.rag = options.rag;
    this.recentMessages = options.recentMessages ?? 2;
    if (!Number.isSafeInteger(this.recentMessages) || this.recentMessages < 0) throw new MAROllamaError('`recentMessages` doit être un entier positif ou nul');
    this.allowUnverifiedRag = options.allowUnverifiedRag ?? false;
    this.libraries = [...(options.libraries ?? [])];
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.select = options.select ?? selectRecentWithinBudget;
    this.doFetch = options.fetch ?? fetch;
    this.store = options.store ?? (new MARContentStore() as unknown as S);
    this.agent = options.agent ?? new MARAgent({ onSeal: this.store.onSeal });
  }

  /**
   * Ingère un fichier (TXT, MD, PDF basique) dans une bibliothèque que cet agent pourra citer, via le RAG.
   * Sans RAG branché, les documents sont scellés mais pas envoyés au modèle.
   */
  public async ingestFile(filePath: string, options: { library?: string; chunkTokens?: number; force?: boolean } = {}): Promise<MARIngestResult> {
    const library = options.library ?? MAR_DEFAULT_LIBRARY;
    const ingester = new MARDocumentIngester({ store: this.store, library, chunkTokens: options.chunkTokens, agent: this.agent });
    const result = await ingester.ingestFile(filePath, { force: options.force });
    if (!this.libraries.includes(library)) this.libraries.push(library);
    if (this.captureKV && !result.skipped) await this.captureKVFor(filePath);
    return result;
  }

  private async captureKVFor(filePath: string): Promise<void> {
    try {
      if (!/\.(txt|md)$/i.test(filePath)) throw new Error('capture KV : seuls les fichiers .txt et .md sont pris en charge');
      const buf = fs.readFileSync(filePath);
      const text = buf.toString('utf8');
      if (!Buffer.from(text, 'utf8').equals(buf)) throw new Error('capture KV : le fichier n\'est pas de l\'UTF-8 valide');
      const { bytes } = await marKvCapture(this.kvEngine!, { kind: 'text', text });
      this.kvCaptured.push(this.kvStore!.put(bytes));
      this.lastKVError = undefined;
    } catch (err) { this.lastKVError = (err as Error).message; }
  }

  /** Historique de l'onglet, relu et revérifié (chaîne et racines Merkle), rôles compris. Lève si le store est altéré. */
  public history(tabId: string): MAROllamaMessage[] {
    return this.store.fullHistory(tabId).map(decodeMessage);
  }

  /** Un tour : envoie `userText` avec le contexte sélectionné, puis scelle la question et la réponse. */
  public async chat(tabId: string, userText: string): Promise<MAROllamaTurn> {
    if (typeof userText !== 'string' || userText.length === 0) throw new MAROllamaError('message vide');
    // Un seul tour à la fois par onglet : deux tours simultanés scelleraient des lots entremêlés.
    if (this.busy.has(tabId)) throw new MAROllamaError(`un tour est déjà en cours sur l'onglet ${tabId}`);
    this.busy.add(tabId);
    try {
      // Reprise : l'agent est resynchronisé sur la tête du store, dont la chaîne vient d'être vérifiée.
      marSyncTab(this.agent, this.store, tabId);
      const budget = this.autoWin ? marSuggestWindow({ text: userText, documents: this.libraries.length, history: (this.store.headOf(tabId)?.depth ?? -1) + 1 }).windowSize : this.budget;
      this.lastWindow = budget;
      let ragReport: MAROllamaTurn['rag'];
      let history: MAROllamaMessage[];
      let context: MAROllamaMessage[];
      if (this.rag) {
        // Chemin RAG : on ne relit que les derniers lots + ceux que le RAG désigne (plus de relecture complète à chaque tour).
        let built;
        try {
          built = await marBuildContext({
            store: this.store, tabId, userText, windowSize: budget, rag: this.rag, recentMessages: this.recentMessages,
            allowUnverified: this.allowUnverifiedRag, libraries: this.libraries
          });
        } catch (err) {
          throw new MAROllamaError((err as Error).message);
        }
        context = built.messages;
        history = [];
        ragReport = built.rag;
      } else {
        history = this.history(tabId);
        context = this.select(history, budget);
      }
      const messages = [
        ...(this.system ? [{ role: 'system', content: this.system }] : []),
        ...context,
        { role: 'user', content: userText }
      ];
      const reply = await this.callEngine(messages);

      // Le moteur a répondu : on scelle les deux messages d'un coup. En cas d'échec, rien ne reste en attente.
      const headBefore = this.agent.getHead(tabId);
      try {
        this.agent.addMessage(tabId, encodeMessage({ role: 'user', content: userText }));
        this.agent.addMessage(tabId, encodeMessage({ role: 'assistant', content: reply.text }));
        const checkpoint = this.agent.createMemoryCheckpoint(tabId, userText.slice(0, 60));
        if (this.onTurn) {
          try {
            this.onTurn({ tabId, userText, sent: messages, contextCount: context.length, windowSize: budget, reply: reply.text, checkpoint, parentHash: headBefore?.hash ?? null, model: this.model,
              ...(ragReport ? { rag: { returned: ragReport.returned, verified: ragReport.verified, unverified: ragReport.unverified, rejected: ragReport.rejected.length } } : {}) });
          } catch (err) { (this.warn)(`journal des tours : ${(err as Error).message}`); }
        }
        return {
          text: reply.text,
          checkpoint,
          promptTokens: reply.promptTokens,
          completionTokens: reply.completionTokens,
          ...(reply.promptEvaluatedTokens !== undefined ? { promptEvaluatedTokens: reply.promptEvaluatedTokens } : {}),
          contextMessages: context.length,
          // avec un RAG l'historique n'est pas relu en entier : estimation à 2 messages par échange (ce que scelle cet adaptateur)
          totalMessages: this.rag ? ((this.store.headOf(tabId)?.depth ?? -1) + 1) * 2 : history.length,
          ...(ragReport ? { rag: ragReport } : {})
        };
      } catch (err) {
        this.agent.closeTab(tabId, { discardPending: true });
        if (headBefore) this.agent.restoreTab(tabId, headBefore); // tête déjà vérifiée au début du tour
        throw err;
      }
    } finally {
      this.busy.delete(tabId);
    }
  }

  protected async callEngine(messages: { role: string; content: string }[]): Promise<{ text: string; promptTokens?: number; completionTokens?: number; promptEvaluatedTokens?: number }> {
    let res: Response;
    try {
      res = await this.doFetch(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: this.model, messages, stream: false, options: this.ollamaOptions }),
        signal: AbortSignal.timeout(this.timeoutMs)
      });
    } catch (err) {
      throw new MAROllamaError(`Ollama injoignable sur ${this.baseUrl} (${(err as Error).message})`);
    }
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 300);
      throw new MAROllamaError(`Ollama a répondu HTTP ${res.status} : ${detail}`);
    }
    let json: any;
    try {
      json = await res.json();
    } catch {
      throw new MAROllamaError('réponse d\'Ollama illisible (JSON invalide)');
    }
    const text = json?.message?.content;
    if (typeof text !== 'string') throw new MAROllamaError('réponse d\'Ollama inattendue : message.content absent');
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
    return { text, promptTokens: num(json.prompt_eval_count), completionTokens: num(json.eval_count) };
  }
}
