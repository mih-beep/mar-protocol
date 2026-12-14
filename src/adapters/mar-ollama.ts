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
}

export interface MAROllamaTurn {
  text: string;
  checkpoint: MARCheckpoint;
  /** Tokens du prompt, tels que mesurés par Ollama (undefined si non rapportés). */
  promptTokens?: number;
  completionTokens?: number;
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
  private readonly model: string;
  private readonly baseUrl: string;
  private readonly budget: number;
  private readonly system?: string;
  private readonly ollamaOptions: Record<string, unknown>;
  private readonly timeoutMs: number;
  private readonly select: (h: readonly MAROllamaMessage[], b: number) => MAROllamaMessage[];
  private readonly doFetch: typeof fetch;
  private readonly rag?: MAR_RAG_Interface;
  private readonly recentMessages: number;
  private readonly allowUnverifiedRag: boolean;
  private readonly libraries: string[];
  public readonly windowSize: number;
  private readonly busy = new Set<string>();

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
    return result;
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
      let ragReport: MAROllamaTurn['rag'];
      let history: MAROllamaMessage[];
      let context: MAROllamaMessage[];
      if (this.rag) {
        // Chemin RAG : on ne relit que les derniers lots + ceux que le RAG désigne (plus de relecture complète à chaque tour).
        let built;
        try {
          built = await marBuildContext({
            store: this.store, tabId, userText, windowSize: this.budget, rag: this.rag, recentMessages: this.recentMessages,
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
        context = this.select(history, this.budget);
      }
      const messages = [
        ...(this.system ? [{ role: 'system', content: this.system }] : []),
        ...context,
        { role: 'user', content: userText }
      ];
      const reply = await this.callOllama(messages);

      // Le moteur a répondu : on scelle les deux messages d'un coup. En cas d'échec, rien ne reste en attente.
      const headBefore = this.agent.getHead(tabId);
      try {
        this.agent.addMessage(tabId, encodeMessage({ role: 'user', content: userText }));
        this.agent.addMessage(tabId, encodeMessage({ role: 'assistant', content: reply.text }));
        const checkpoint = this.agent.createMemoryCheckpoint(tabId, userText.slice(0, 60));
        return {
          text: reply.text,
          checkpoint,
          promptTokens: reply.promptTokens,
          completionTokens: reply.completionTokens,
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

  private async callOllama(messages: { role: string; content: string }[]) {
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
