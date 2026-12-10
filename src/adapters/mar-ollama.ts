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
import type { MARCheckpoint } from '../mar-core.js';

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

export interface MAROllamaOptions {
  /** Nom du modèle Ollama (ex. « llama3.2 »). Obligatoire. */
  model: string;
  /** Adresse d'Ollama. Défaut : http://localhost:11434 */
  baseUrl?: string;
  /** Budget de contexte, en tokens estimés (octets / 4). Défaut : 2000. */
  budgetTokens?: number;
  /** Message système envoyé à chaque appel. Il n'est pas scellé : il appartient à la configuration, pas à la mémoire. */
  system?: string;
  /** Options du moteur transmises telles quelles (temperature, num_ctx...). */
  ollamaOptions?: Record<string, unknown>;
  /** Délai maximal d'un appel, en ms. Défaut : 120000. */
  timeoutMs?: number;
  /** Store existant (par exemple après `importState`) : permet de reprendre une session. */
  store?: MARContentStore;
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

export class MAROllama {
  public readonly store: MARContentStore;
  public readonly agent: MARAgent;
  private readonly model: string;
  private readonly baseUrl: string;
  private readonly budget: number;
  private readonly system?: string;
  private readonly ollamaOptions: Record<string, unknown>;
  private readonly timeoutMs: number;
  private readonly select: (h: readonly MAROllamaMessage[], b: number) => MAROllamaMessage[];
  private readonly doFetch: typeof fetch;
  private readonly busy = new Set<string>();

  constructor(options: MAROllamaOptions) {
    if (typeof options?.model !== 'string' || options.model.length === 0) throw new MAROllamaError('`model` est obligatoire');
    this.model = options.model;
    this.baseUrl = (options.baseUrl ?? 'http://localhost:11434').replace(/\/+$/, '');
    this.budget = options.budgetTokens ?? 2000;
    if (!Number.isSafeInteger(this.budget) || this.budget <= 0) throw new MAROllamaError('`budgetTokens` doit être un entier positif');
    this.system = options.system;
    this.ollamaOptions = options.ollamaOptions ?? {};
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.select = options.select ?? selectRecentWithinBudget;
    this.doFetch = options.fetch ?? fetch;
    this.store = options.store ?? new MARContentStore();
    this.agent = new MARAgent({ onSeal: this.store.onSeal });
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
      // Reprise : l'agent n'a pas encore l'onglet, mais le store (importé du disque) oui.
      if (this.agent.getHead(tabId) === null) {
        const head = this.store.headOf(tabId);
        if (head) this.agent.restoreTab(tabId, head, this.store.lookup);
      }
      const history = this.history(tabId);
      const context = this.select(history, this.budget);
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
          totalMessages: history.length
        };
      } catch (err) {
        this.agent.closeTab(tabId, { discardPending: true });
        if (headBefore) this.agent.restoreTab(tabId, headBefore, this.store.lookup);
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
