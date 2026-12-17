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
 * API Anthropic native (/v1/messages) et Gemini native (:generateContent) : voir `upstreams` et src/dialects.ts ; chaque dialecte suit les mêmes règles
 * (seul `messages`/`contents` est remplacé, tour courant intact, flux relayé sans tampon, seule la réponse finale en texte est scellée).
 * Limites assumées : pas l'API « responses » d'OpenAI ; pas de TLS (HTTP local) ; Anthropic et Gemini non validés contre les vrais services
 * (testés contre des faux amonts qui imitent leurs formats).
 */
import * as http from 'node:http';
import * as crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { MARAgent } from './adapters/mar-agent.js';
import { marSyncTab, parentKeyOf, type MARStore } from './store.js';
import { MAR_DIALECTS, type MARDialect, type MARDialectId, type MARTurnPlan, type MARStreamResult } from './dialects.js';
import { marRedactBinary, type MARTurnLog, type MARTurnContextMessage } from './turnlog.js';
import { assertWindowSize, checkWindowSize, marBuildContext, MAR_DEFAULT_WINDOW, type MARHardware, type MARRagReport, type MARStablePrefixOptions, type MAR_RAG_Interface } from './rag.js';
import type { MARCheckpoint } from './mar-core.js';
import { marSuggestWindow } from './autowindow.js';
import { SESSION_RE, assertNewSession, SessionNameError } from './portable.js';

export interface MARProxySessionConfig {
  windowSize?: number;
  libraries?: string[];
}

export interface MAROpenAIProxyOptions {
  store: MARStore;
  /** Base de l'API amont de type OpenAI, sans slash final (ex. https://api.openai.com/v1, http://localhost:11434/v1). Facultatif si `upstreams` en donne une autre. */
  upstreamUrl?: string;
  /**
   * APIs natives, servies en plus de la route OpenAI (une mémoire, trois langages) :
   *  - `anthropic` : POST /v1/messages (par défaut https://api.anthropic.com) ; `cacheControl` (défaut : oui) pose cache_control sur le préfixe stable ;
   *  - `gemini` : POST /v1beta/models/<modèle>:generateContent et :streamGenerateContent (par défaut https://generativelanguage.googleapis.com).
   * `apiKey` : clé envoyée à cet amont (remplace celle du client). Obligatoire pour chaque amont dès que `accessToken` est défini.
   */
  upstreams?: {
    anthropic?: { url?: string; apiKey?: string; cacheControl?: boolean };
    gemini?: { url?: string; apiKey?: string };
  };
  /** Journal des tours (Glass Box) : entrée effective et sortie de chaque tour, chaînées. Voir src/turnlog.ts et src/audit.ts. */
  turnLog?: MARTurnLog;
  /** Clé envoyée à l'amont. Sans elle, l'en-tête Authorization du client est transmis tel quel. */
  apiKey?: string;
  /** Jeton exigé des clients (Authorization: Bearer ...). Recommandé dès que `apiKey` est défini. Exige `apiKey`, sauf avec `passthroughAuth`. */
  accessToken?: string;
  /**
   * Mode « clé du client » (`--passthrough-auth`) : le proxy ne détient aucune clé fournisseur. La clé du client
   * (Authorization, x-api-key, x-goog-api-key) traverse le proxy telle quelle. Incompatible avec `apiKey` et `upstreams.*.apiKey`.
   * Avec `accessToken`, le jeton du proxy doit arriver dans `x-mar-access-token` : Authorization porte la clé du client.
   * Cet en-tête n'est jamais relayé à l'amont.
   */
  passthroughAuth?: boolean;
  windowSize?: number;
  /** Mode Auto-Intelligent : propose une fenêtre par tour (voir `marSuggestWindow`). Un `x-mar-window` ou un `windowSize` de session l'emporte toujours. */
  autoWindow?: boolean;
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



const FORWARD: Record<MARDialectId, string[]> = {
  openai: ['authorization', 'openai-organization', 'openai-project', 'openai-beta', 'accept', 'http-referer', 'x-title'],
  anthropic: ['x-api-key', 'authorization', 'anthropic-version', 'anthropic-beta', 'accept'],
  gemini: ['x-goog-api-key', 'x-goog-user-project', 'accept']
};
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-length', 'content-encoding', 'upgrade', 'te', 'trailer', 'proxy-authenticate', 'proxy-authorization', 'set-cookie']);
const DEFAULT_BASE = { anthropic: 'https://api.anthropic.com', gemini: 'https://generativelanguage.googleapis.com' };
const GEMINI_CHAT = /^\/(v1beta|v1alpha|v1)\/models\/([A-Za-z0-9._-]+):(generateContent|streamGenerateContent)$/;

class HttpError extends Error {
  constructor(public readonly status: number, message: string, public readonly code = 'mar_error') {
    super(message);
  }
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

/** Où et comment parler à l'amont pour une requête. */
interface Target { dialect: MARDialectId; url: string; headers: (contentType?: string) => Record<string, string> }
interface ChatRoute { dialect: MARDialect; target: Target; stream?: boolean }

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
    const up = options.upstreams ?? {};
    if (options.upstreamUrl === undefined && up.anthropic === undefined && up.gemini === undefined) throw new Error('[MAR-Proxy] au moins un amont est requis (upstreamUrl, upstreams.anthropic ou upstreams.gemini)');
    if (options.upstreamUrl !== undefined && !/^https?:\/\//.test(options.upstreamUrl)) throw new Error('[MAR-Proxy] upstreamUrl doit commencer par http:// ou https://');
    for (const [k, v] of Object.entries(up)) if (v?.url !== undefined && !/^https?:\/\//.test(v.url)) throw new Error(`[MAR-Proxy] upstreams.${k}.url doit commencer par http:// ou https://`);
    if (options.passthroughAuth) {
      const keyed = options.apiKey !== undefined || Object.values(up).some((v) => v?.apiKey !== undefined);
      if (keyed) throw new Error("[MAR-Proxy] passthroughAuth exclut apiKey et upstreams.*.apiKey : la clé est celle du client, le proxy n'en détient aucune");
    } else if (options.accessToken !== undefined) {
      const missing = [options.upstreamUrl !== undefined && options.apiKey === undefined ? 'apiKey' : '', up.anthropic && up.anthropic.apiKey === undefined ? 'upstreams.anthropic.apiKey' : '', up.gemini && up.gemini.apiKey === undefined ? 'upstreams.gemini.apiKey' : ''].filter(Boolean);
      if (missing.length) throw new Error(`[MAR-Proxy] accessToken exige une clé pour chaque amont (manque : ${missing.join(', ')}) : sinon le client enverrait deux clés dans le même en-tête (ou utilisez passthroughAuth)`);
    }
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
    if (!['127.0.0.1', '::1', 'localhost'].includes(host.toLowerCase()) && !this.o.accessToken) {
      return Promise.reject(new Error('[MAR-Proxy] écoute distante refusée sans accessToken : le proxy transporte des clés et des conversations ; utilisez un jeton et un reverse proxy TLS'));
    }
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, host, () => {
        const p = (this.server.address() as AddressInfo).port;
        const urlHost = host.includes(':') ? `[${host}]` : host;
        resolve({ host, port: p, url: `http://${urlHost}:${p}/v1` });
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

  /**
   * Query string à transmettre à l'amont. Le paramètre `key` est retiré : le proxy l'accepte comme jeton d'accès
   * (voir `checkAccess`), il ne doit jamais partir vers le fournisseur ni finir dans ses journaux d'accès.
   */
  private upstreamSearch(url: URL): string {
    const q = new URLSearchParams(url.search);
    q.delete('key');
    const s = q.toString();
    return s ? '?' + s : '';
  }

  /** Amont d'un dialecte : URL de base et en-têtes. 404 si ce dialecte n'est pas configuré. */
  private target(id: MARDialectId, upstreamPath: string, req: http.IncomingMessage, url: URL): Target {
    const forward = (h: Record<string, string>): void => { for (const name of FORWARD[id]) { const v = req.headers[name]; if (typeof v === 'string') h[name] = v; } };
    if (id === 'openai') {
      if (this.o.upstreamUrl === undefined) throw new HttpError(404, "l'API OpenAI n'est pas configurée sur ce proxy", 'provider_not_configured');
      return {
        dialect: id, url: this.o.upstreamUrl + upstreamPath.replace(/^\/v1(?=\/|$)/, '') + this.upstreamSearch(url),
        headers: (ct) => { const h: Record<string, string> = {}; if (ct !== undefined) h['content-type'] = ct; forward(h); if (this.o.apiKey !== undefined) h.authorization = `Bearer ${this.o.apiKey}`; return h; }
      };
    }
    const cfg = this.o.upstreams?.[id];
    if (cfg === undefined) throw new HttpError(404, `l'API ${id} n'est pas configurée sur ce proxy`, 'provider_not_configured');
    const base = (cfg.url ?? DEFAULT_BASE[id]).replace(/\/+$/, '').replace(/\/v1(beta|alpha)?$/, '');
    if (id === 'anthropic') {
      return {
        dialect: id, url: base + upstreamPath + this.upstreamSearch(url),
        headers: (ct) => {
          const h: Record<string, string> = {}; if (ct !== undefined) h['content-type'] = ct; forward(h);
          if (cfg.apiKey !== undefined) { delete h.authorization; h['x-api-key'] = cfg.apiKey; }
          if (h['anthropic-version'] === undefined) h['anthropic-version'] = '2023-06-01';
          return h;
        }
      };
    }
    const q = new URLSearchParams(url.search);
    if (cfg.apiKey !== undefined) q.delete('key'); // la clé configurée remplace celle du client, y compris dans l'URL
    const qs = q.toString();
    return {
      dialect: id, url: base + upstreamPath + (qs ? '?' + qs : ''),
      headers: (ct) => { const h: Record<string, string> = {}; if (ct !== undefined) h['content-type'] = ct; forward(h); if (cfg.apiKey !== undefined) h['x-goog-api-key'] = cfg.apiKey; return h; }
    };
  }

  /** En-têtes de la réponse amont, relayés tels quels (sauf ceux qui n'ont de sens que sur la connexion amont). */
  private relayedHeaders(up: Response): Record<string, string> {
    const h: Record<string, string> = {};
    up.headers.forEach((v, k) => { if (!HOP_BY_HOP.has(k.toLowerCase())) h[k] = v; });
    return h;
  }

  /**
   * Le jeton d'accès peut arriver comme chaque famille de clients envoie sa clé : Authorization, x-api-key, x-goog-api-key, ?key=.
   * Avec `passthroughAuth`, ces en-têtes portent la clé du client : seul `x-mar-access-token` fait foi.
   */
  private authorized(req: http.IncomingMessage, url: URL): boolean {
    if (this.o.accessToken === undefined) return true;
    const candidates: unknown[] = this.o.passthroughAuth
      ? [req.headers['x-mar-access-token']]
      : [/^Bearer (.+)$/.exec(String(req.headers.authorization ?? ''))?.[1], req.headers['x-api-key'], req.headers['x-goog-api-key'], url.searchParams.get('key')];
    const given = candidates.filter((x): x is string => typeof x === 'string' && x !== '');
    const b = crypto.createHash('sha256').update(this.o.accessToken).digest();
    let ok = false;
    for (const g of given) ok = crypto.timingSafeEqual(crypto.createHash('sha256').update(g).digest(), b) || ok;
    return ok;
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
      // CORS n'est pas une protection CSRF : un POST simple (multipart/form-data, par ex.)
      // peut atteindre localhost sans pré-vol. Refuser toute origine présente mais non autorisée.
      if (typeof req.headers.origin === 'string' && !corsOk) throw new HttpError(403, 'origine refusée', 'forbidden_origin');
      if (req.method === 'OPTIONS') { // pré-vol : jamais d'accès pour une origine non déclarée
        if (!corsOk) throw new HttpError(403, 'origine refusée', 'forbidden_origin');
        res.writeHead(204, {
          'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
          'access-control-allow-headers': String(req.headers['access-control-request-headers'] ?? 'authorization, content-type, x-api-key, x-goog-api-key, anthropic-version'),
          'access-control-max-age': '600'
        });
        return void res.end();
      }
      const url = new URL(req.url ?? '/', 'http://x');
      if (!this.authorized(req, url)) throw new HttpError(401, 'jeton d\'accès invalide', 'invalid_access_token');
      let path = url.pathname;
      let pathSession: string | undefined;
      const sm = /^\/s\/([A-Za-z0-9_-]{1,64})(?=\/)/.exec(path);
      if (sm) { pathSession = sm[1]; path = path.slice(sm[0].length); }
      const versioned = /^\/v1(\/|$)/.test(path);
      const route = path.replace(/^\/v1(?=\/|$)/, '');
      // Gemini (chemins avec « : », /v1beta)
      const g = GEMINI_CHAT.exec(path);
      if (req.method === 'POST' && g) return await this.chat(req, res, pathSession, url, { dialect: MAR_DIALECTS.gemini, target: this.target('gemini', path, req, url), stream: g[3] === 'streamGenerateContent' });
      if (/^\/(v1beta|v1alpha)(\/|$)/.test(path) || /^\/v1\/models\/[^/]*:/.test(path)) return await this.relay(req, res, this.target('gemini', path, req, url));
      // Anthropic
      if (req.method === 'POST' && versioned && route === '/messages') return await this.chat(req, res, pathSession, url, { dialect: MAR_DIALECTS.anthropic, target: this.target('anthropic', '/v1/messages', req, url) });
      if (versioned && /^\/messages(\/|$)/.test(route)) return await this.relay(req, res, this.target('anthropic', '/v1' + route, req, url));
      // OpenAI
      if (req.method === 'POST' && route === '/chat/completions' && (versioned || path === route)) return await this.chat(req, res, pathSession, url, { dialect: MAR_DIALECTS.openai, target: this.target('openai', '/chat/completions', req, url) });
      if (versioned && route !== '') return await this.relay(req, res, this.target('openai', route, req, url));
      throw new HttpError(404, `route non prise en charge : ${req.method} ${path}`, 'not_found');
    } catch (err) {
      if (err instanceof HttpError) return this.fail(res, err.status, err.message, err.code);
      this.fail(res, 500, (err as Error).message, 'internal_error');
    }
  }

  /** Route que MAR n'interprète pas (modèles, embeddings, audio, images, comptage de tokens...) : relayée telle quelle, flux compris. */
  private async relay(req: http.IncomingMessage, res: http.ServerResponse, target: Target): Promise<void> {
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
    const body = hasBody ? await this.readBody(req, this.o.maxRelayBytes ?? 64 * 2 ** 20) : undefined;
    const ac = new AbortController();
    res.on('close', () => { if (!res.writableEnded) ac.abort(); });
    let up: Response;
    try {
      up = await this.doFetch(target.url, {
        method: req.method, headers: target.headers(typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined),
        body: body && body.length > 0 ? new Uint8Array(body) : undefined, redirect: 'manual', signal: AbortSignal.any([ac.signal, AbortSignal.timeout(this.o.upstreamTimeoutMs ?? 600_000)])
      });
    } catch (err) {
      throw new HttpError(502, `API amont injoignable (${(err as Error).message})`, 'upstream_unreachable');
    }
    this.o.onEvent?.({ type: 'relay', reason: new URL(target.url).pathname, status: up.status });
    res.writeHead(up.status, this.relayedHeaders(up));
    if (up.body === null) return void res.end();
    try { for await (const chunk of up.body as unknown as AsyncIterable<Uint8Array>) await writeChunk(res, chunk); } catch { /* client ou amont parti */ }
    res.end();
  }

  private async chat(req: http.IncomingMessage, res: http.ServerResponse, pathSession: string | undefined, url: URL, route: ChatRoute): Promise<void> {
    if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) throw new HttpError(415, 'content-type application/json requis', 'unsupported_media_type');
    const raw = await this.readBody(req, this.o.maxBodyBytes ?? 8 * 2 ** 20);
    let body: Record<string, unknown>;
    try {
      const v = JSON.parse(raw.toString('utf8'));
      if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error();
      body = v as Record<string, unknown>;
    } catch { throw new HttpError(400, 'JSON invalide', 'invalid_json'); }
    const plan = route.dialect.id === 'anthropic' && !(Number.isSafeInteger(body.max_tokens) && (body.max_tokens as number) > 0)
      ? { reason: "max_tokens absent : requête invalide, transmise telle quelle pour que l'amont réponde lui-même" }
      : route.dialect.analyze(body, this.o.nonTextHistory ?? 'passthrough');
    if ('reason' in plan) return await this.passthrough(req, res, raw, route, plan.reason);

    const sessionRaw = req.headers[this.sessionHeader];
    const session = pathSession ?? (typeof sessionRaw === 'string' && sessionRaw !== '' ? sessionRaw : this.defaultSession);
    if (!SESSION_RE.test(session)) throw new HttpError(400, `${this.sessionHeader} invalide (lettres, chiffres, _ et -, 64 max)`, 'invalid_session');
    const { windowSize, libraries } = this.settings(session, typeof req.headers['x-mar-window'] === 'string' ? req.headers['x-mar-window'] : undefined);
    if (this.busy.has(session)) throw new HttpError(409, `un tour est déjà en cours sur la session ${session}`, 'session_busy');
    this.busy.add(session);
    try {
      const explicit = typeof req.headers['x-mar-window'] === 'string' || this.o.sessions?.[session]?.windowSize !== undefined;
      const win = this.o.autoWindow && !explicit
        ? marSuggestWindow({ text: plan.userText, documents: libraries.length, history: (this.o.store.headOf(session)?.depth ?? -1) + 1 }).windowSize
        : windowSize;
      await this.memoryTurn(req, res, body, plan, route, session, win, libraries);
    } finally {
      this.busy.delete(session);
    }
  }

  // --- sans mémoire ----------------------------------------------------------------------------------------------
  private async passthrough(req: http.IncomingMessage, res: http.ServerResponse, raw: Buffer, route: ChatRoute, reason: string): Promise<void> {
    this.o.onEvent?.({ type: 'passthrough', reason });
    const ac = new AbortController();
    res.on('close', () => { if (!res.writableEnded) ac.abort(); });
    const up = await this.send(route.target, raw, ac.signal);
    res.writeHead(up.status, { ...this.relayedHeaders(up), 'x-mar-passthrough': reason.replace(/[^\x20-\x7e]/g, '?') });
    if (up.body === null) return void res.end();
    try { for await (const chunk of up.body as unknown as AsyncIterable<Uint8Array>) await writeChunk(res, chunk); } catch { /* client ou amont parti */ }
    res.end();
  }

  private async send(target: Target, body: string | Buffer, signal: AbortSignal): Promise<Response> {
    try {
      return await this.doFetch(target.url, {
        method: 'POST', headers: target.headers('application/json'), body: typeof body === 'string' ? body : new Uint8Array(body),
        redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(this.o.upstreamTimeoutMs ?? 600_000)])
      });
    } catch (err) {
      throw new HttpError(502, `API amont injoignable (${(err as Error).message})`, 'upstream_unreachable');
    }
  }

  // --- avec mémoire ----------------------------------------------------------------------------------------------
  private async memoryTurn(
    req: http.IncomingMessage, res: http.ServerResponse, body: Record<string, unknown>, plan: MARTurnPlan, route: ChatRoute,
    session: string, windowSize: number, libraries: string[]
  ): Promise<void> {
    const store = this.o.store;
    if (store.headOf(session) === undefined) { // session nouvelle : minuscules, et aucune collision de casse (rien n'est renommé)
      try { assertNewSession(session, store.tabs()); } catch (err) {
        if (err instanceof SessionNameError) throw new HttpError(err.code === 'invalid' ? 400 : 409, err.message, err.code === 'invalid' ? 'invalid_session' : 'session_case_collision');
        throw err;
      }
    }
    const dialect = route.dialect;
    const userText = plan.userText;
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
    // Anthropic et Gemini exigent que la conversation commence par l'utilisateur : un message d'assistant en tête de fenêtre est écarté.
    let context = built.messages;
    let stableCount = built.stableCount;
    if (dialect.firstMustBeUser) while (context.length > 0 && context[0].role === 'assistant') { context = context.slice(1); if (stableCount > 0) stableCount--; }
    const cacheControl = dialect.id === 'openai' ? this.o.cacheControl === true : dialect.id === 'anthropic' ? this.o.upstreams?.anthropic?.cacheControl !== false : false;
    // Ordre de la requête : [système][préfixe stable][partie variable : RAG, derniers échanges][tour courant du client, intact]
    const upstreamBody = JSON.stringify(dialect.build(body, plan, context, stableCount, { cacheControl }));

    const ac = new AbortController();
    res.on('close', () => { if (!res.writableEnded) ac.abort(); }); // client parti : on ne scelle pas une réponse incomplète
    const up = await this.send(route.target, upstreamBody, ac.signal);
    const info = {
      session, contextMessages: context.length, stableMessages: stableCount,
      rag: built.rag ? { returned: built.rag.returned, verified: built.rag.verified, unverified: built.rag.unverified, rejected: built.rag.rejected.length } : undefined
    };
    const marHeaders = (cp?: MARCheckpoint): Record<string, string> => ({
      'x-mar-session': session, 'x-mar-sealed': String(cp !== undefined), 'x-mar-context-messages': String(context.length),
      'x-mar-stable-messages': String(stableCount),
      ...(cp ? { 'x-mar-checkpoint': cp.hash, 'x-mar-depth': String(cp.depth) } : {}),
      ...(built.rag ? { 'x-mar-rag': `verified=${built.rag.verified};rejected=${built.rag.rejected.length}` } : {})
    });
    // Ce qui est scellé : le texte de la question (avec la mention des pièces jointes, qui ne sont pas mémorisées) et la réponse finale.
    const sealedUser = plan.userAttachments.length > 0 ? `${userText}\n[pièce jointe non mémorisée : ${plan.userAttachments.join(', ')}]` : userText;
    const headBefore = this.agent.getHead(session)?.hash ?? null;
    const ragKept = built.rag ? built.rag.verified + built.rag.unverified : 0;
    const journal = (result: { answer: string; toolCalls: unknown[] }, cp: MARCheckpoint | undefined): void => {
      const log = this.o.turnLog;
      if (!log) return;
      try {
        const ctx: MARTurnContextMessage[] = context.map((m, i) => ({ role: m.role, content: m.content, origin: i < stableCount ? 'stable' : i < stableCount + ragKept ? 'rag' : 'recent' }));
        log.append({
          session, ts: new Date().toISOString(), dialect: dialect.id, model: typeof body.model === 'string' ? body.model : (/models\/([^/:]+):/.exec(route.target.url)?.[1]),
          parentHash: cp ? parentKeyOf(cp) : headBefore, checkpointHash: cp?.hash ?? null, question: sealedUser,
          input: { system: marRedactBinary(plan.system), context: ctx, tail: marRedactBinary(plan.tail), windowSize, ...(info.rag ? { rag: info.rag } : {}) },
          output: { text: result.answer, toolCalls: result.toolCalls.map((t) => marRedactBinary(t)) }
        });
      } catch (err) { (this.o.onWarning ?? ((m) => console.warn(`[MAR] ${m}`)))(`journal des tours : ${(err as Error).message}`); }
    };

    if (!up.ok) { // erreur de l'amont : relayée telle quelle, rien n'est scellé
      res.writeHead(up.status, { ...this.relayedHeaders(up), ...marHeaders() });
      res.end(Buffer.from(await up.arrayBuffer()));
      this.o.onEvent?.({ type: 'turn', ...info, sealed: false, status: up.status });
      return;
    }

    const isStream = route.stream ?? body.stream === true;
    if (isStream) {
      res.writeHead(200, { ...this.relayedHeaders(up), 'x-accel-buffering': 'no', ...marHeaders() });
      res.flushHeaders();
      res.socket?.setNoDelay(true);
      // Les octets partent vers le client tels qu'ils arrivent. Une copie est analysée pour reconstituer la réponse.
      const tap = dialect.tap();
      try {
        for await (const chunk of up.body as unknown as AsyncIterable<Uint8Array>) { await writeChunk(res, chunk); tap.feed(chunk); }
      } catch { /* client ou amont parti : on n'a pas vu la fin */ }
      const r: MARStreamResult = tap.end();
      const complete = r.finished && !r.failed; // interrompu avant la fin : jamais scellé. Si la fin a été vue, la réponse est complète.
      let sealed: MARCheckpoint | undefined;
      if (complete && r.toolCalls.length === 0 && r.answer !== '') { try { sealed = this.seal(session, sealedUser, r.answer); } catch { sealed = undefined; } }
      if (complete && (sealed || r.toolCalls.length > 0)) journal(r, sealed);
      res.end();
      this.o.onEvent?.({ type: 'turn', ...info, sealed: sealed !== undefined, checkpoint: sealed?.hash, depth: sealed?.depth });
      return;
    }

    const buf = Buffer.from(await up.arrayBuffer());
    let parsed: { answer?: string; toolCalls: unknown[] } = { toolCalls: [] };
    try { parsed = dialect.parse(buf); } catch { /* réponse non JSON : relayée, non scellée */ }
    let cp: MARCheckpoint | undefined;
    if (parsed.answer !== undefined) { try { cp = this.seal(session, sealedUser, parsed.answer); } catch { cp = undefined; } }
    if (cp || parsed.toolCalls.length > 0) journal({ answer: parsed.answer ?? '', toolCalls: parsed.toolCalls }, cp);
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
