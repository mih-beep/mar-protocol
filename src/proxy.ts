/**
 * Proxy compatible OpenAI : un point d'entrée local (`POST /v1/chat/completions`) qui donne une mémoire MAR à n'importe
 * quel client OpenAI sans le modifier. Pointez le client vers `http://127.0.0.1:8080/v1` :
 *
 *   client  ->  MAR (sélectionne dans la fenêtre, vérifie, scelle)  ->  API amont (OpenAI, Ollama /v1, vLLM, OpenRouter...)
 *
 * Ce que le proxy fait, et seulement cela :
 *  - il ne touche qu'au champ `messages`. Tout le reste du corps (tools, tool_choice, functions, function_call,
 *    response_format, stream_options, temperature...) part tel quel vers l'amont ;
 *  - MAR garde la mémoire, pas le client : l'historique envoyé par le client est remplacé par le contexte que MAR
 *    reconstruit dans la fenêtre `windowSize` (messages entiers, relus et vérifiés par leur checkpoint). Le « tour courant »
 *    du client (du dernier message `user` à la fin : message, éventuelles images, appels d'outils et résultats) est transmis
 *    intact, octet pour octet, après ce contexte. Les messages système du client passent en tête ;
 *  - le flux SSE est relayé au fil de l'eau, chunk par chunk, sans tampon ni réécriture ; le proxy en lit une COPIE pour
 *    sceller la réponse à la fin. Les en-têtes de la réponse amont sont relayés ;
 *  - les autres routes `/v1/*` (embeddings, audio, images, modèles...) sont relayées sans interprétation ;
 *  - une requête que la mémoire ne peut pas servir sans rien perdre (historique contenant des images ou des appels d'outils
 *    d'un tour précédent, `n` > 1, aucun message utilisateur) est transmise telle quelle, sans mémoire, avec l'en-tête
 *    `x-mar-passthrough: <raison>`. On ne filtre jamais un contenu que MAR ne sait pas indexer : on s'abstient.
 *
 * Cache de préfixe (OpenAI : −50 % sur les tokens en cache, automatique ; Anthropic : `cache_control`) : un cache ne sert que si
 * le début de la requête est identique d'un tour à l'autre. Le contexte est donc construit en deux parties (`marBuildContext`,
 * option `stablePrefix`, activée par défaut ici) : un PRÉFIXE STABLE (système + historique en blocs alignés, qui ne change que
 * quand un bloc se complète) puis une PARTIE VARIABLE (derniers échanges + passages du RAG + question). Le RAG ne touche jamais
 * au préfixe. `cacheControl: true` pose en plus `cache_control: {type: 'ephemeral'}` sur le dernier bloc du préfixe, pour les
 * amonts qui le comprennent (non vérifié contre un vrai point d'accès Anthropic : à valider avant de s'y fier ; ne l'activez pas
 * pour OpenAI, qui n'attend pas ce champ).
 *
 * Sessions : une session = une chaîne MAR. On la choisit par le chemin (`http://localhost:8080/s/medecin/v1`, utile pour les
 * clients qui n'ont pas de champ « en-têtes »), sinon par l'en-tête `x-mar-session`, sinon `default`. Plusieurs agents
 * (un médecin, un avocat) partagent ainsi le même store avec des mémoires, des fenêtres et des bibliothèques séparées.
 *
 * Sécurité : écoute 127.0.0.1 ; refuse les en-têtes Host étrangers (DNS rebinding) et tout corps qui n'est pas du JSON
 * déclaré `application/json` ; ne répond à un pré-vol CORS que pour les origines de `allowedOrigins` (aucune par défaut).
 * Si vous configurez `apiKey`, tout processus local peut dépenser cette clé : ajoutez `accessToken`. Aucune clé n'est journalisée.
 * Limites assumées : API « chat completions » seulement (ni l'API Anthropic native, ni « responses ») ; pas de TLS (HTTP local).
 */
import * as http from 'node:http';
import * as crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { MARAgent } from './adapters/mar-agent.js';
import { marSyncTab, type MARStore } from './store.js';
import { assertWindowSize, checkWindowSize, marBuildContext, MAR_DEFAULT_WINDOW, type MARHardware, type MARRagReport, type MARStablePrefixOptions, type MAR_RAG_Interface } from './rag.js';
import type { MARCheckpoint } from './mar-core.js';

export interface MARProxySessionConfig {
  windowSize?: number;
  libraries?: string[];
}

export interface MAROpenAIProxyOptions {
  store: MARStore;
  /** Base de l'API amont, sans slash final (ex. https://api.openai.com/v1, http://localhost:11434/v1). */
  upstreamUrl: string;
  /** Clé envoyée à l'amont. Sans elle, l'en-tête Authorization du client est transmis tel quel. */
  apiKey?: string;
  /** Jeton exigé des clients (Authorization: Bearer ...). Recommandé dès que `apiKey` est défini. Exige `apiKey`. */
  accessToken?: string;
  windowSize?: number;
  rag?: MAR_RAG_Interface;
  libraries?: string[];
  recentMessages?: number;
  allowUnverifiedRag?: boolean;
  /** Réglages par session (fenêtre, bibliothèques). Ce qui n'y figure pas prend les valeurs par défaut ci-dessus. */
  sessions?: Record<string, MARProxySessionConfig>;
  defaultSession?: string;
  sessionHeader?: string;
  /**
   * Préfixe stable pour le cache de l'amont (défaut : activé). `false` : fenêtre glissante simple (le préfixe change à chaque tour).
   */
  promptCache?: boolean | MARStablePrefixOptions;
  /** Pose `cache_control: {type: 'ephemeral'}` sur le dernier bloc du préfixe stable (amonts de type Anthropic). Défaut : non. */
  cacheControl?: boolean;
  /**
   * Historique du client contenant des images ou des appels d'outils (tours précédents) :
   * 'passthrough' (défaut) transmet la requête intacte, sans mémoire ; 'drop' garde la mémoire MAR et laisse ces éléments de côté.
   */
  nonTextHistory?: 'passthrough' | 'drop';
  /** Origines web autorisées à appeler le proxy depuis un navigateur (pré-vol CORS). Aucune par défaut. '*' exige `accessToken`. */
  allowedOrigins?: string[];
  /** Valeurs d'en-tête Host acceptées (sans port). Défaut : localhost, 127.0.0.1, [::1]. */
  allowedHosts?: string[];
  maxBodyBytes?: number;
  /** Taille maximale d'une requête relayée sans interprétation (envoi d'audio, d'images...). Défaut : 64 Mio. */
  maxRelayBytes?: number;
  upstreamTimeoutMs?: number;
  /** Agent partagé qui scelle dans `store`. Défaut : un agent propre au proxy. */
  agent?: MARAgent;
  fetch?: typeof fetch;
  hardware?: MARHardware;
  onWarning?: (message: string) => void;
  /** Observation (journalisation, métriques). Ne reçoit ni clé ni contenu de message. */
  onEvent?: (event: MARProxyEvent) => void;
}

export interface MARProxyEvent {
  type: 'turn' | 'passthrough' | 'relay' | 'error';
  session?: string;
  checkpoint?: string;
  depth?: number;
  sealed?: boolean;
  contextMessages?: number;
  /** Messages du préfixe stable (début de la requête, identique d'un tour à l'autre). */
  stableMessages?: number;
  rag?: Pick<MARRagReport, 'returned' | 'verified' | 'unverified'> & { rejected: number };
  reason?: string;
  status?: number;
}

type Msg = Record<string, unknown> & { role: string };

const SESSION_RE = /^[A-Za-z0-9_-]{1,64}$/;
const FORWARD = ['authorization', 'openai-organization', 'openai-project', 'openai-beta', 'accept', 'anthropic-version', 'anthropic-beta', 'http-referer', 'x-title'];
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-length', 'content-encoding', 'upgrade', 'te', 'trailer', 'proxy-authenticate', 'proxy-authorization', 'set-cookie']);
const IMAGE_TOKENS = 800; // estimation forfaitaire d'un bloc non textuel, pour réserver de la place dans la fenêtre
const tok = (s: string): number => Math.ceil(Buffer.byteLength(s, 'utf8') / 4);

class HttpError extends Error {
  constructor(public readonly status: number, message: string, public readonly code = 'mar_error') {
    super(message);
  }
}

/** Texte d'un contenu OpenAI (chaîne, ou tableau de blocs) et types des blocs non textuels. */
function contentParts(content: unknown): { text: string; other: string[]; valid: boolean } {
  if (typeof content === 'string') return { text: content, other: [], valid: true };
  if (!Array.isArray(content)) return { text: '', other: [], valid: content === null || content === undefined };
  const texts: string[] = [];
  const other: string[] = [];
  for (const p of content) {
    const part = p as { type?: unknown; text?: unknown };
    if (part?.type === 'text' && typeof part.text === 'string') texts.push(part.text);
    else other.push(typeof part?.type === 'string' ? part.type : 'inconnu');
  }
  return { text: texts.join('\n'), other, valid: true };
}

function msgTokens(m: Msg): number {
  const c = contentParts(m.content);
  let n = tok(c.text) + c.other.length * IMAGE_TOKENS + 4;
  for (const k of ['tool_calls', 'function_call']) if (m[k] !== undefined) n += tok(JSON.stringify(m[k]));
  return n;
}

/** Marque le message comme fin de préfixe cacheable (bloc de contenu avec `cache_control`). */
function withCacheControl(m: Msg): Msg {
  const mark = { type: 'ephemeral' };
  if (typeof m.content === 'string') return { ...m, content: [{ type: 'text', text: m.content, cache_control: mark }] };
  if (Array.isArray(m.content) && m.content.length > 0) {
    const parts = m.content.slice();
    parts[parts.length - 1] = { ...(parts[parts.length - 1] as object), cache_control: mark };
    return { ...m, content: parts };
  }
  return m;
}

function writeChunk(res: http.ServerResponse, chunk: Uint8Array): Promise<void> {
  if (res.destroyed || res.writableEnded) return Promise.resolve();
  if (res.write(chunk)) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => { res.off('drain', done); res.off('close', done); resolve(); };
    res.once('drain', done);
    res.once('close', done);
  });
}

export class MAROpenAIProxy {
  public readonly server: http.Server;
  private readonly o: MAROpenAIProxyOptions;
  private readonly agent: MARAgent;
  private readonly doFetch: typeof fetch;
  private readonly busy = new Set<string>();
  private readonly sessionHeader: string;
  private readonly defaultSession: string;
  private readonly windowSize: number;
  private readonly hosts: Set<string>;
  private warned = new Set<number>();

  constructor(options: MAROpenAIProxyOptions) {
    this.o = options;
    if (!/^https?:\/\//.test(options.upstreamUrl)) throw new Error('[MAR-Proxy] upstreamUrl doit commencer par http:// ou https://');
    if (options.accessToken !== undefined && options.apiKey === undefined) throw new Error('[MAR-Proxy] accessToken exige apiKey (sinon le client enverrait deux clés dans le même en-tête)');
    if (options.accessToken !== undefined && options.accessToken.length < 16) throw new Error('[MAR-Proxy] accessToken : 16 caractères minimum');
    if (options.allowedOrigins?.includes('*') && options.accessToken === undefined) throw new Error("[MAR-Proxy] allowedOrigins '*' exige accessToken (sinon n'importe quelle page web pourrait utiliser le proxy)");
    this.windowSize = assertWindowSize(options.windowSize ?? MAR_DEFAULT_WINDOW);
    for (const [name, cfg] of Object.entries(options.sessions ?? {})) {
      if (!SESSION_RE.test(name)) throw new Error(`[MAR-Proxy] nom de session invalide : ${name}`);
      if (cfg.windowSize !== undefined) assertWindowSize(cfg.windowSize);
    }
    this.sessionHeader = (options.sessionHeader ?? 'x-mar-session').toLowerCase();
    this.defaultSession = options.defaultSession ?? 'default';
    if (!SESSION_RE.test(this.defaultSession)) throw new Error('[MAR-Proxy] defaultSession invalide');
    this.hosts = new Set((options.allowedHosts ?? ['localhost', '127.0.0.1', '[::1]']).map((h) => h.toLowerCase()));
    this.agent = options.agent ?? new MARAgent({ onSeal: options.store.onSeal });
    this.doFetch = options.fetch ?? fetch;
    this.server = http.createServer((req, res) => { void this.handle(req, res); });
  }

  /** Démarre l'écoute (127.0.0.1 par défaut). Port 0 : un port libre est choisi. */
  public listen(port = 8080, host = '127.0.0.1'): Promise<{ host: string; port: number; url: string }> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, host, () => {
        const p = (this.server.address() as AddressInfo).port;
        resolve({ host, port: p, url: `http://${host}:${p}/v1` });
      });
    });
  }

  public close(): Promise<void> {
    return new Promise((resolve) => { this.server.close(() => resolve()); this.server.closeAllConnections?.(); });
  }

  // --- utilitaires -----------------------------------------------------------------------------------------------
  private fail(res: http.ServerResponse, status: number, message: string, code: string): void {
    if (!res.headersSent) {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ error: { message, type: status >= 500 ? 'server_error' : 'invalid_request_error', code } }));
    } else res.end();
    this.o.onEvent?.({ type: 'error', status, reason: code });
  }

  private async readBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let n = 0;
    for await (const c of req) {
      n += (c as Buffer).length;
      if (n > limit) throw new HttpError(413, 'corps de requête trop gros', 'request_too_large');
      chunks.push(c as Buffer);
    }
    return Buffer.concat(chunks);
  }

  private upstreamHeaders(req: http.IncomingMessage, contentType: string | undefined = 'application/json'): Record<string, string> {
    const h: Record<string, string> = {};
    if (contentType !== undefined) h['content-type'] = contentType;
    for (const name of FORWARD) {
      const v = req.headers[name];
      if (typeof v === 'string') h[name] = v;
    }
    if (this.o.apiKey !== undefined) h.authorization = `Bearer ${this.o.apiKey}`; // la clé configurée remplace celle du client
    return h;
  }

  /** En-têtes de la réponse amont, relayés tels quels (sauf ceux qui n'ont de sens que sur la connexion amont). */
  private relayedHeaders(up: Response): Record<string, string> {
    const h: Record<string, string> = {};
    up.headers.forEach((v, k) => { if (!HOP_BY_HOP.has(k.toLowerCase())) h[k] = v; });
    return h;
  }

  private authorized(req: http.IncomingMessage): boolean {
    if (this.o.accessToken === undefined) return true;
    const given = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ''))?.[1] ?? '';
    const a = crypto.createHash('sha256').update(given).digest();
    const b = crypto.createHash('sha256').update(this.o.accessToken).digest();
    return crypto.timingSafeEqual(a, b);
  }

  private settings(session: string, windowHeader: string | undefined): { windowSize: number; libraries: string[] } {
    const cfg = this.o.sessions?.[session] ?? {};
    let windowSize = cfg.windowSize ?? this.windowSize;
    if (windowHeader !== undefined) {
      const n = Number(windowHeader);
      try { windowSize = assertWindowSize(n); } catch { throw new HttpError(400, 'x-mar-window invalide (entier entre 256 et 10 000 000)', 'invalid_window'); }
    }
    if (!this.warned.has(windowSize)) {
      this.warned.add(windowSize);
      for (const w of checkWindowSize(windowSize, this.o.hardware).warnings) (this.o.onWarning ?? ((m) => console.warn(`[MAR] ${m}`)))(w);
    }
    return { windowSize, libraries: cfg.libraries ?? this.o.libraries ?? [] };
  }

  /** CORS : seules les origines déclarées reçoivent des en-têtes d'autorisation. */
  private cors(req: http.IncomingMessage, res: http.ServerResponse): boolean {
    const origin = req.headers.origin;
    if (typeof origin !== 'string') return false;
    const allowed = this.o.allowedOrigins ?? [];
    if (!(allowed.includes('*') || allowed.includes(origin))) return false;
    res.setHeader('access-control-allow-origin', allowed.includes('*') ? '*' : origin);
    res.setHeader('vary', 'Origin');
    res.setHeader('access-control-expose-headers', 'x-mar-session, x-mar-sealed, x-mar-checkpoint, x-mar-depth, x-mar-context-messages, x-mar-stable-messages, x-mar-rag, x-mar-passthrough');
    return true;
  }

  // --- routage ---------------------------------------------------------------------------------------------------
  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      const host = (req.headers.host ?? '').toLowerCase().replace(/:\d+$/, '');
      if (!this.hosts.has(host)) throw new HttpError(403, 'hôte refusé', 'forbidden_host');
      const corsOk = this.cors(req, res);
      if (req.method === 'OPTIONS') { // pré-vol : jamais d'accès pour une origine non déclarée
        if (!corsOk) throw new HttpError(403, 'origine refusée', 'forbidden_origin');
        res.writeHead(204, {
          'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
          'access-control-allow-headers': String(req.headers['access-control-request-headers'] ?? 'authorization, content-type'),
          'access-control-max-age': '600'
        });
        return void res.end();
      }
      if (!this.authorized(req)) throw new HttpError(401, 'jeton d\'accès invalide', 'invalid_access_token');
      const url = new URL(req.url ?? '/', 'http://x');
      let path = url.pathname;
      let pathSession: string | undefined;
      const sm = /^\/s\/([A-Za-z0-9_-]{1,64})(?=\/)/.exec(path);
      if (sm) { pathSession = sm[1]; path = path.slice(sm[0].length); }
      const versioned = /^\/v1(\/|$)/.test(path);
      const route = path.replace(/^\/v1(?=\/|$)/, '');
      if (req.method === 'POST' && route === '/chat/completions') return await this.chat(req, res, pathSession, url.search);
      if (versioned && route !== '') return await this.relay(req, res, route + url.search);
      throw new HttpError(404, `route non prise en charge : ${req.method} ${path}`, 'not_found');
    } catch (err) {
      if (err instanceof HttpError) return this.fail(res, err.status, err.message, err.code);
      this.fail(res, 500, (err as Error).message, 'internal_error');
    }
  }

  /** Route que MAR n'interprète pas (modèles, embeddings, audio, images...) : relayée telle quelle, flux compris. */
  private async relay(req: http.IncomingMessage, res: http.ServerResponse, suffix: string): Promise<void> {
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
    const body = hasBody ? await this.readBody(req, this.o.maxRelayBytes ?? 64 * 2 ** 20) : undefined;
    const ac = new AbortController();
    res.on('close', () => { if (!res.writableEnded) ac.abort(); });
    let up: Response;
    try {
      up = await this.doFetch(this.o.upstreamUrl + suffix, {
        method: req.method, headers: this.upstreamHeaders(req, typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined),
        body: body && body.length > 0 ? new Uint8Array(body) : undefined, signal: AbortSignal.any([ac.signal, AbortSignal.timeout(this.o.upstreamTimeoutMs ?? 600_000)])
      });
    } catch (err) {
      throw new HttpError(502, `API amont injoignable (${(err as Error).message})`, 'upstream_unreachable');
    }
    this.o.onEvent?.({ type: 'relay', reason: suffix.split('?')[0], status: up.status });
    res.writeHead(up.status, this.relayedHeaders(up));
    if (up.body === null) return void res.end();
    try { for await (const chunk of up.body as unknown as AsyncIterable<Uint8Array>) await writeChunk(res, chunk); } catch { /* client ou amont parti */ }
    res.end();
  }

  private async chat(req: http.IncomingMessage, res: http.ServerResponse, pathSession: string | undefined, search: string): Promise<void> {
    if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) throw new HttpError(415, 'content-type application/json requis', 'unsupported_media_type');
    const raw = await this.readBody(req, this.o.maxBodyBytes ?? 8 * 2 ** 20);
    let body: Record<string, unknown>;
    try {
      const v = JSON.parse(raw.toString('utf8'));
      if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error();
      body = v as Record<string, unknown>;
    } catch { throw new HttpError(400, 'JSON invalide', 'invalid_json'); }

    const plan = this.analyze(body);
    if ('reason' in plan) return await this.passthrough(req, res, raw, search, plan.reason);

    const sessionRaw = req.headers[this.sessionHeader];
    const session = pathSession ?? (typeof sessionRaw === 'string' && sessionRaw !== '' ? sessionRaw : this.defaultSession);
    if (!SESSION_RE.test(session)) throw new HttpError(400, `${this.sessionHeader} invalide (lettres, chiffres, _ et -, 64 max)`, 'invalid_session');
    const { windowSize, libraries } = this.settings(session, typeof req.headers['x-mar-window'] === 'string' ? req.headers['x-mar-window'] : undefined);
    if (this.busy.has(session)) throw new HttpError(409, `un tour est déjà en cours sur la session ${session}`, 'session_busy');
    this.busy.add(session);
    try {
      await this.memoryTurn(req, res, body, plan, session, windowSize, libraries, search);
    } finally {
      this.busy.delete(session);
    }
  }

  /**
   * Découpe la requête : messages système (en tête), tour courant (du dernier message `user` à la fin, transmis intact),
   * et ce que MAR doit remplacer (l'historique entre les deux). Ou la raison pour laquelle MAR doit s'abstenir.
   */
  private analyze(body: Record<string, unknown>): { reason: string } | { systems: Msg[]; tail: Msg[]; userText: string; userAttachments: string[]; reserved: number } {
    const msgs = body.messages;
    if (!Array.isArray(msgs) || msgs.length === 0) return { reason: 'messages absents' };
    if (msgs.some((m) => typeof m !== 'object' || m === null || typeof (m as Msg).role !== 'string')) return { reason: 'messages mal formés' };
    if (body.n !== undefined && body.n !== 1) return { reason: 'n > 1 : plusieurs réponses, rien à sceller' };
    const all = msgs as Msg[];
    let u = -1;
    for (let i = all.length - 1; i >= 0; i--) if (all[i].role === 'user') { u = i; break; }
    if (u < 0) return { reason: 'aucun message utilisateur' };
    const user = contentParts(all[u].content);
    if (!user.valid || user.text.trim() === '') return { reason: 'message utilisateur sans texte' };

    const systems: Msg[] = [];
    for (const m of all.slice(0, u)) {
      if (m.role === 'system' || m.role === 'developer') { systems.push(m); continue; }
      if ((this.o.nonTextHistory ?? 'passthrough') === 'drop') continue;
      const c = contentParts(m.content);
      const plain = (m.role === 'user' || m.role === 'assistant') && c.valid && c.other.length === 0 && m.tool_calls === undefined && m.function_call === undefined;
      if (!plain) return { reason: 'historique avec images ou appels d\'outils : transmis intact, sans mémoire' };
    }
    const tail = all.slice(u);
    let reserved = systems.reduce((n, m) => n + msgTokens(m), 0) + tail.reduce((n, m) => n + msgTokens(m), 0);
    for (const k of ['tools', 'functions', 'tool_choice', 'function_call', 'response_format']) if (body[k] !== undefined) reserved += tok(JSON.stringify(body[k]));
    return { systems, tail, userText: user.text, userAttachments: [...new Set(user.other)], reserved };
  }

  // --- sans mémoire ----------------------------------------------------------------------------------------------
  private async passthrough(req: http.IncomingMessage, res: http.ServerResponse, raw: Buffer, search: string, reason: string): Promise<void> {
    this.o.onEvent?.({ type: 'passthrough', reason });
    const ac = new AbortController();
    res.on('close', () => { if (!res.writableEnded) ac.abort(); });
    const up = await this.send(req, raw, ac.signal, search);
    res.writeHead(up.status, { ...this.relayedHeaders(up), 'x-mar-passthrough': reason.replace(/[^\x20-\x7e]/g, '?') });
    if (up.body === null) return void res.end();
    try { for await (const chunk of up.body as unknown as AsyncIterable<Uint8Array>) await writeChunk(res, chunk); } catch { /* client ou amont parti */ }
    res.end();
  }

  private async send(req: http.IncomingMessage, body: string | Buffer, signal: AbortSignal, search: string): Promise<Response> {
    try {
      return await this.doFetch(this.o.upstreamUrl + '/chat/completions' + search, {
        method: 'POST', headers: this.upstreamHeaders(req), body: typeof body === 'string' ? body : new Uint8Array(body),
        signal: AbortSignal.any([signal, AbortSignal.timeout(this.o.upstreamTimeoutMs ?? 600_000)])
      });
    } catch (err) {
      throw new HttpError(502, `API amont injoignable (${(err as Error).message})`, 'upstream_unreachable');
    }
  }

  // --- avec mémoire ----------------------------------------------------------------------------------------------
  private async memoryTurn(
    req: http.IncomingMessage, res: http.ServerResponse, body: Record<string, unknown>,
    plan: { systems: Msg[]; tail: Msg[]; userText: string; userAttachments: string[]; reserved: number },
    session: string, windowSize: number, libraries: string[], search: string
  ): Promise<void> {
    const store = this.o.store;
    const { systems, tail, userText } = plan;
    const stablePrefix = this.o.promptCache === undefined ? true : this.o.promptCache;

    let built;
    try {
      marSyncTab(this.agent, store, session); // chaîne vérifiée avant tout : une mémoire corrompue n'est jamais envoyée au modèle
      built = await marBuildContext({
        store, tabId: session, userText, windowSize, rag: this.o.rag, recentMessages: this.o.recentMessages,
        allowUnverified: this.o.allowUnverifiedRag, libraries, reservedTokens: plan.reserved, stablePrefix
      });
    } catch (err) {
      throw new HttpError(500, `mémoire MAR inutilisable : ${(err as Error).message}`, 'mar_integrity_error');
    }
    // Ordre de la requête : [système][préfixe stable][partie variable : RAG, derniers échanges][tour courant du client, intact]
    let outMessages: Msg[] = [...systems, ...built.messages.map((m) => ({ ...m })), ...tail];
    if (this.o.cacheControl) {
      const markAt = systems.length + built.stableCount - 1;
      if (markAt >= 0) outMessages = outMessages.map((m, i) => (i === markAt ? withCacheControl(m) : m));
    }
    const upstreamBody = JSON.stringify({ ...body, messages: outMessages });

    const ac = new AbortController();
    res.on('close', () => { if (!res.writableEnded) ac.abort(); }); // client parti : on ne scelle pas une réponse incomplète
    const up = await this.send(req, upstreamBody, ac.signal, search);
    const info = {
      session, contextMessages: built.messages.length, stableMessages: built.stableCount,
      rag: built.rag ? { returned: built.rag.returned, verified: built.rag.verified, unverified: built.rag.unverified, rejected: built.rag.rejected.length } : undefined
    };
    const marHeaders = (cp?: MARCheckpoint): Record<string, string> => ({
      'x-mar-session': session, 'x-mar-sealed': String(cp !== undefined), 'x-mar-context-messages': String(built.messages.length),
      'x-mar-stable-messages': String(built.stableCount),
      ...(cp ? { 'x-mar-checkpoint': cp.hash, 'x-mar-depth': String(cp.depth) } : {}),
      ...(built.rag ? { 'x-mar-rag': `verified=${built.rag.verified};rejected=${built.rag.rejected.length}` } : {})
    });
    // Ce qui est scellé : le texte de la question (avec la mention des pièces jointes, qui ne sont pas mémorisées) et la réponse finale.
    const sealedUser = plan.userAttachments.length > 0 ? `${userText}\n[pièce jointe non mémorisée : ${plan.userAttachments.join(', ')}]` : userText;

    if (!up.ok) { // erreur de l'amont : relayée telle quelle, rien n'est scellé
      res.writeHead(up.status, { ...this.relayedHeaders(up), ...marHeaders() });
      res.end(Buffer.from(await up.arrayBuffer()));
      this.o.onEvent?.({ type: 'turn', ...info, sealed: false, status: up.status });
      return;
    }

    if (body.stream === true) {
      res.writeHead(200, { ...this.relayedHeaders(up), 'x-accel-buffering': 'no', ...marHeaders() });
      res.flushHeaders();
      res.socket?.setNoDelay(true);
      // Les octets partent vers le client tels qu'ils arrivent. Une copie est analysée pour reconstituer la réponse.
      const decoder = new TextDecoder();
      let buffer = '';
      let answer = '';
      let finished = false;
      let failed = false;
      let toolCalls = false;
      const handleLine = (line: string): void => {
        if (!line.startsWith('data:')) return;
        const data = line.slice(5).trim();
        if (data === '[DONE]') { finished = true; return; }
        try {
          const j = JSON.parse(data) as { error?: unknown; choices?: { delta?: { content?: unknown; tool_calls?: unknown; function_call?: unknown }; finish_reason?: unknown }[] };
          if (j.error !== undefined) failed = true;
          const c = j.choices?.[0];
          if (typeof c?.delta?.content === 'string') answer += c.delta.content;
          if (c?.delta?.tool_calls !== undefined || c?.delta?.function_call !== undefined || c?.finish_reason === 'tool_calls' || c?.finish_reason === 'function_call') toolCalls = true;
          if (c?.finish_reason === 'stop' || c?.finish_reason === 'length') finished = true;
        } catch { /* ligne de données non JSON : relayée sans être interprétée */ }
      };
      try {
        for await (const chunk of up.body as unknown as AsyncIterable<Uint8Array>) {
          await writeChunk(res, chunk);
          buffer += decoder.decode(chunk, { stream: true });
          let nl: number;
          while ((nl = buffer.indexOf('\n')) >= 0) { handleLine(buffer.slice(0, nl).replace(/\r$/, '')); buffer = buffer.slice(nl + 1); }
        }
        if (buffer) handleLine(buffer.replace(/\r$/, ''));
      } catch {
        if (!finished) failed = true; // interrompu avant la fin : jamais scellé. Si la fin a été vue, la réponse est complète.
      }
      let sealed: MARCheckpoint | undefined;
      if (finished && !failed && !toolCalls && answer !== '') { try { sealed = this.seal(session, sealedUser, answer); } catch { sealed = undefined; } }
      res.end();
      this.o.onEvent?.({ type: 'turn', ...info, sealed: sealed !== undefined, checkpoint: sealed?.hash, depth: sealed?.depth });
      return;
    }

    const buf = Buffer.from(await up.arrayBuffer());
    let answer: string | undefined;
    try {
      const j = JSON.parse(buf.toString('utf8')) as { choices?: { message?: { content?: unknown; tool_calls?: unknown; function_call?: unknown } }[] };
      const msg = j.choices?.[0]?.message;
      if (j.choices?.length === 1 && typeof msg?.content === 'string' && msg.content !== '' && msg.tool_calls === undefined && msg.function_call === undefined) answer = msg.content;
    } catch { /* réponse non JSON : relayée, non scellée */ }
    let cp: MARCheckpoint | undefined;
    if (answer !== undefined) { try { cp = this.seal(session, sealedUser, answer); } catch { cp = undefined; } }
    res.writeHead(200, { ...this.relayedHeaders(up), 'content-length': String(buf.length), ...marHeaders(cp) });
    res.end(buf);
    this.o.onEvent?.({ type: 'turn', ...info, sealed: cp !== undefined, checkpoint: cp?.hash, depth: cp?.depth });
  }

  /** Scelle la question et la réponse dans un seul checkpoint. En cas d'échec, rien ne reste en attente. */
  private seal(session: string, userText: string, answer: string): MARCheckpoint {
    const before = this.agent.getHead(session);
    try {
      this.agent.addMessage(session, JSON.stringify({ role: 'user', content: userText }));
      this.agent.addMessage(session, JSON.stringify({ role: 'assistant', content: answer }));
      return this.agent.createMemoryCheckpoint(session, userText.slice(0, 60));
    } catch (err) {
      this.agent.closeTab(session, { discardPending: true });
      if (before) this.agent.restoreTab(session, before);
      throw err;
    }
  }
}
