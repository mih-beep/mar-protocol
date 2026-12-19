/**
 * MAR App : interface locale de référence pour MAR. Une application HÔTE : elle utilise le SDK, ne le modifie pas.
 *
 *   npm run app            puis ouvrir http://127.0.0.1:8787
 *
 * Variables : MAR_APP_PORT (8787), MAR_APP_DATA (./data/app), OLLAMA_URL (http://localhost:11434),
 *             MAR_WINDOW_SIZE ou --window-size=4000 (fenêtre active, défaut 4000 ; ancien nom : MAR_BUDGET),
 *             MAR_APP_RAG (module d'un RAG, ex. ./plugins/example-rag.ts), MAR_HMAC_KEY (≥ 32 octets : état chiffré de MAC), MAR_APP_MAX_MODEL_GB (100).
 *
 * Sécurité : écoute 127.0.0.1 uniquement ; refuse les Host étrangers (DNS rebinding) ; toute écriture exige l'en-tête
 * `x-mar-app: 1` (une page web tierce ne peut pas l'envoyer sans pré-vol, qu'on ne répond jamais) et un Origin identique.
 * Pas d'authentification : c'est une application mono-utilisateur sur la machine locale. Ne l'exposez pas sur un réseau.
 */
import * as http from 'node:http';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MAROllama, MARContentStore, MARStorage, marExportArchive, marVerifyArchive, marExportFile, marImportFile, marVerifyFile, marScanStore, MARMediaStore, MAROpenAIProxy, MARFileError, MARTurnLog, marBuildAudit, marWriteAudit, marWriteFile, marVerifyAudit, marReadFile, marRedactBinary, marSuggestWindow, zipWrite, decodeMessage, assertWindowSize, checkWindowSize, MAR_DEFAULT_WINDOW, MAR_MIN_WINDOW, MAR_MAX_WINDOW, humanError, MARLocalRag, type MAR_RAG_Interface } from '../src/index.js';
import * as fs from 'node:fs';
import { ModelLibrary, ModelError } from './models.js';
import { SESSION_RE, assertNewSession, SessionNameError, byCodepoint } from '../src/portable.js';
import { SettingsError, defaultSettings, parseSettingsPatch, readSettings, savedRagChoice, writeSettings, type AppSettings, type OllamaEmbedSettings, type SemanticBackend, type SemanticMode } from './settings.js';
import { ragOptions, resolveRag, ragUnavailableReason, type RagEnvironment, type SemanticState } from './rag-catalog.js';
import { MAREmbeddingsOllama, normalizeOllamaUrl } from '../src/embeddings-ollama.js';
import { MAREmbeddingsOnnx } from '../src/embeddings-onnx.js';
import { MAREmbeddingsError, type MAREmbeddings } from '../src/embeddings.js';
import { MARVectorStore, MARVectorStoreError } from '../src/vector-store.js';
import { MARSemanticRag, type IndexResult } from '../src/rag-semantic.js';
import { MARStatsLog, aggregate, tourFromTurn, STATS_RANGES, WORDS_PER_TOKEN, type StatsRange, type MARStatsTourView } from '../src/stats.js';

export interface AppOptions {
  dataDir: string;
  ollamaUrl: string;
  /** Fenêtre active par défaut, en tokens estimés. */
  windowSize: number;
  /** Moteur de recherche branché (MAR_RAG_Interface). Sans lui : derniers messages dans la fenêtre. */
  rag?: MAR_RAG_Interface;
  hmacKey?: string;
  maxModelBytes: number;
  fetch?: typeof fetch;
  /** Proxy OpenAI intégré (onglet « Proxy »). Port 8080 par défaut ; 0 : port libre (tests). */
  proxyPort?: number;
  /** API cible du proxy. Défaut : Ollama (`<ollamaUrl>/v1`), qui n'exige aucune clé. */
  proxyUpstream?: string;
  /** Clé de l'API cible, lue de l'environnement (jamais saisie dans la page, jamais renvoyée par l'API). */
  proxyApiKey?: string;
  /** Mode Auto-Intelligent : propose la fenêtre de chaque tour (le curseur, s'il est touché, l'emporte). */
  autoWindow?: boolean;
  /** Dossier du modèle sémantique local (celui qui contient manifest.json). Défaut : <dataDir>/models/multilingual-e5-small. */
  onnxModelDir?: string;
}

/** Politique de la page et de son script : aucun script inline, le script vient de 'self' (/app.js). */
const CSP = "default-src 'self'; style-src 'unsafe-inline'; script-src 'self'; connect-src 'self'";
const MAX_JSON = 1_000_000;
const MAX_MESSAGE_CHARS = 100_000;
/** Derniers échanges envoyés quand un moteur de recherche est actif (sans lui, la fenêtre complète est utilisée). */
const RAG_RECENT = 6;
/** Message affiché quand la mémoire active demandée est hors bornes (en mots, comme dans l'interface). */
const windowRangeCode = { code: 'window-range', params: { min: MAR_MIN_WINDOW, max: MAR_MAX_WINDOW } } as const;
const windowRangeMessage = () => `La mémoire active doit être comprise entre ${MAR_MIN_WINDOW.toLocaleString('fr-FR')} et ${MAR_MAX_WINDOW.toLocaleString('fr-FR')} mots.`;
const HERE = path.dirname(fileURLToPath(import.meta.url));

export async function createApp(opts: AppOptions): Promise<http.Server> {
  await fsp.mkdir(opts.dataDir, { recursive: true });
  const doFetch = opts.fetch ?? fetch;
  const storage = new MARStorage(path.join(opts.dataDir, 'sessions.json'), opts.hmacKey ? { hmacKey: opts.hmacKey, backup: true } : { backup: true });
  const store = new MARContentStore();
  const snap = await storage.load(); // lève si corrompu : on ne reprend jamais un état douteux
  if (snap) store.importState(snap);
  const library = new ModelLibrary(opts.dataDir, opts.maxModelBytes);

  // --- Réglages (mode débutant/expert, moteur de recherche) et moteurs de recherche (F.0, F.1) ---------------------
  // Le moteur Classique est un index SQLite dérivé de la mémoire scellée : il se reconstruit et ne modifie jamais le store.
  const pluginName = opts.rag ? (opts.rag.constructor?.name && opts.rag.constructor.name !== 'Object' ? opts.rag.constructor.name : 'plugin MAR_RAG_Interface') : undefined;
  let classique: MARLocalRag | undefined;
  let classiqueError: unknown;
  try {
    await fsp.mkdir(path.join(opts.dataDir, 'rag'), { recursive: true });
    classique = new MARLocalRag({ path: path.join(opts.dataDir, 'rag', 'index.sqlite') });
  } catch (err) { classiqueError = err; }
  const settingsFile = path.join(opts.dataDir, 'settings.json');
  let settings: AppSettings = await readSettings(settingsFile, defaultSettings(Boolean(opts.rag)));
  let settingsSave: Promise<unknown> = Promise.resolve();
  const saveSettings = (s: AppSettings) => {
    const run = settingsSave.then(() => writeSettings(settingsFile, s));
    settingsSave = run.catch(() => undefined);
    return run;
  };
  // --- Recherche sémantique (embeddings Ollama) : indépendante du moteur par mots. Tant qu'Ollama n'a pas répondu à un test,
  // le moteur n'est pas proposé. Une panne après validation n'est jamais silencieuse : elle est gardée et affichée.
  type EmbedErrorView = { code: string; error: string; params?: Record<string, string> };
  const embedErr = (err: unknown): EmbedErrorView => {
    if (err instanceof MAREmbeddingsError || err instanceof MARVectorStoreError) {
      const params = (err as { params?: Record<string, string> }).params;
      return { code: `embed-${err.code}`, error: err.message, ...(params ? { params } : {}) };
    }
    return { code: 'embed-unknown', error: (err as Error)?.message ?? 'erreur inconnue' };
  };
  const vectorStore = new MARVectorStore({ dir: path.join(opts.dataDir, 'rag', 'embeddings') });
  const onnxModelDir = opts.onnxModelDir ?? path.join(opts.dataDir, 'models', 'multilingual-e5-small');
  let semanticReady = false;
  let semanticValidation: EmbedErrorView | undefined;
  let semanticFingerprint: string | undefined;
  let semanticDimensions: number | undefined;
  let engines: { only: MARSemanticRag; hybrid: MARSemanticRag } | undefined;
  let indexJob: { running: boolean; done: number; total: number; result?: IndexResult; error?: EmbedErrorView } = { running: false, done: 0, total: 0 };
  const semanticConfig = (): OllamaEmbedSettings | undefined => settings.semantic?.ollama;
  /** Moteur d'embeddings activé : celui qui a été choisi et enregistré. Sans choix : aucun (rien n'est activé d'office). */
  const activeBackend = (): SemanticBackend | undefined => {
    const s = settings.semantic;
    if (s?.backend === 'onnx') return 'onnx';
    if (s?.ollama) return 'ollama'; // un réglage ancien (Ollama seul, sans moteur choisi) reste Ollama
    return undefined;
  };
  const semanticEngine = (): MARSemanticRag | undefined => (engines === undefined ? undefined : settings.semantic?.mode === 'semantic' ? engines.only : engines.hybrid);
  const buildEngines = (embeddings: MAREmbeddings) => {
    const only = new MARSemanticRag({ embeddings, storage: vectorStore, store });
    const hybrid = classique ? new MARSemanticRag({ embeddings, storage: vectorStore, store, hybrid: classique }) : only;
    engines = { only, hybrid };
  };
  const ollamaEmbeddings = (cfg: OllamaEmbedSettings, timeoutMs?: number): MAREmbeddings =>
    new MAREmbeddingsOllama({ url: cfg.url, model: cfg.model, ...(timeoutMs ? { timeoutMs } : {}) });
  const onnxEmbeddings = (): MAREmbeddings => new MAREmbeddingsOnnx({ modelDir: onnxModelDir });
  const currentError = (): EmbedErrorView | undefined => {
    if (semanticValidation) return semanticValidation;
    const e = semanticEngine()?.lastError;
    return e ? { code: `embed-${e.code}`, error: e.message } : undefined;
  };
  const stateOfCode = (code: string): SemanticState =>
    code === 'embed-unreachable' || code === 'embed-timeout' ? 'unreachable'
      : code === 'embed-model-missing' ? 'model-missing'
        : code === 'embed-model-changed' ? 'model-changed'
          : code === 'embed-model-not-bundled' || code === 'embed-model-files-missing' ? 'local-missing'
            : code === 'embed-engine-unavailable' || code === 'embed-load-failed' ? 'engine-missing'
              : 'error';
  const semanticStateNow = (): SemanticState => {
    if (!activeBackend()) return 'not-configured';
    if (!semanticReady) return stateOfCode(semanticValidation?.code ?? 'embed-unreachable');
    const e = currentError();
    return e ? stateOfCode(e.code) : 'ready';
  };
  const defaultOllamaUrl = (): string => { try { return normalizeOllamaUrl(opts.ollamaUrl); } catch { return ''; } };
  const semanticStatus = async () => {
    const cfg = semanticConfig();
    const eng = semanticEngine();
    const backend = activeBackend() ?? null;
    const base = {
      configured: backend !== null, backend, url: backend === 'ollama' ? (cfg?.url ?? null) : null,
      model: backend === 'onnx' ? 'multilingual-e5-small' : (backend === 'ollama' ? (cfg?.model ?? null) : null), defaultUrl: defaultOllamaUrl(),
      mode: settings.rag === 'intelligent' ? (settings.semantic?.mode ?? 'hybrid') : 'fts5',
      available: semanticReady, state: semanticStateNow(), dimensions: semanticDimensions ?? null, fingerprint: semanticFingerprint ?? null,
      progress: { running: indexJob.running, done: indexJob.done, total: indexJob.total },
      lastIndex: indexJob.result ?? null, lastIndexError: indexJob.error ?? null,
      error: currentError() ?? null, lastSearch: eng?.lastSearch ?? null,
    };
    if (!eng) return { ...base, indexed: 0, invalid: null };
    const idx = await eng.status(store.tabs(), semanticFingerprint);
    return { ...base, indexed: idx.indexed, invalid: idx.invalid ? 'model-changed' : null };
  };
  // Au démarrage, seul un moteur déjà ACTIVÉ est revalidé : le modèle local n'est jamais chargé pour qui ne l'a pas choisi.
  // Si le moteur répond, il est proposé ; sans choix enregistré, le mode devient « hybride » en mémoire seulement (rien n'est
  // écrit au démarrage). Sinon : mots, sans aucune erreur affichée au démarrage.
  const startup = activeBackend();
  if (startup === 'onnx' || (startup === 'ollama' && semanticConfig())) {
    try {
      buildEngines(startup === 'onnx' ? onnxEmbeddings() : ollamaEmbeddings(semanticConfig()!, 10_000));
      const fp = await engines!.only.fingerprint();
      semanticReady = true;
      semanticFingerprint = fp.fingerprint;
      semanticDimensions = fp.dimensions;
      if (!(await savedRagChoice(settingsFile))) settings = { ...settings, rag: 'intelligent' };
    } catch (err) {
      semanticValidation = embedErr(err);
    }
  }

  const ragEnv = (): RagEnvironment => ({ hasSqlite: classique !== undefined, pluginName, semanticReady, semanticBackend: activeBackend(), semanticState: semanticStateNow() });
  /** Moteur effectif, relu à chaque question : un changement de réglage vaut sans redémarrage, proxy compris. */
  const resolved = () => resolveRag(settings.rag, ragEnv());
  const ragRouter: MAR_RAG_Interface = {
    search: (query, maxTokens, context) => {
      const r = resolved();
      const engine = r.engine === 'classique' ? classique : r.engine === 'personnalise' ? opts.rag : r.engine === 'semantic' ? semanticEngine() : undefined;
      return engine ? engine.search(query, maxTokens, context) : Promise.resolve([]);
    },
  };
  const settingsView = () => ({
    mode: settings.mode,
    rag: settings.rag,
    engine: resolved().engine,
    ragNote: resolved().note ?? null,
    ragState: { fallback: resolved().fallback ?? null, none: resolved().none === true },
    ...(classiqueError !== undefined ? { ragError: humanError(classiqueError, { dir: opts.dataDir }).message, ragErrorKind: humanError(classiqueError, { dir: opts.dataDir }).kind, ragErrorDir: opts.dataDir } : {}),
    options: ragOptions(ragEnv(), settings.mode),
  });

  // --- Statistiques « En chiffres » (F.3) : une ligne par tour dans stats/, jamais dans la mémoire scellée ------------
  const statsLog = new MARStatsLog(path.join(opts.dataDir, 'stats'));
  const parseRange = (v: string | null): StatsRange | undefined => ((STATS_RANGES as readonly string[]).includes(v ?? '') ? (v as StatsRange) : undefined);
  const beginner = () => settings.mode !== 'expert';
  const tourView = (t: MARStatsTourView) => {
    const base = {
      id: t.id, time: t.ts, savedWords: t.saved === null ? null : Math.round(t.saved * WORDS_PER_TOKEN),
      complete: !t.incomplete, verifications: t.verifications, feedback: t.feedback ?? null,
    };
    return beginner() ? base : { ...t, ...base };
  };
  const statsView = (range: StatsRange, tours: MARStatsTourView[], skipped: number) => {
    const agg = aggregate(tours);
    const base = {
      range, turns: agg.turns, savedWords: agg.savedWords, approximate: true, verifications: agg.verifications,
      comparison: { withoutMemoryWords: Math.round(agg.comparedWithout * WORDS_PER_TOKEN), withMemoryWords: Math.round(agg.comparedWith * WORDS_PER_TOKEN), savedRatio: agg.savedRatio },
      feedback: { up: agg.feedback.up, down: agg.feedback.down, positiveRatio: agg.feedback.positiveRatio },
      incomplete: agg.incomplete,
    };
    return beginner() ? base : { ...base, raw: { ...agg, skippedLines: skipped, baselineMethod: agg.baselineEstimated ? 'chars4' : null } };
  };
  const html = await fsp.readFile(path.join(HERE, 'public', 'index.html'));
  const appJs = await fsp.readFile(path.join(HERE, 'public', 'app.js'));
  const i18nJs = await fsp.readFile(path.join(HERE, 'public', 'i18n.js'));

  /** Journal des tours (Glass Box) : ce que le modèle a réellement reçu et répondu, chaîné par empreintes. */
  const turnLog = new MARTurnLog(path.join(opts.dataDir, 'turns'));
  const titles = new Map<string, string>();
  const titleOf = (id: string): string => {
    if (!titles.has(id)) {
      const first = store.fullHistory(id).map(decodeMessage).find((m) => m.role === 'user');
      titles.set(id, (first?.content ?? id).slice(0, 60));
    }
    return titles.get(id)!;
  };
  const busy = new Set<string>();
  const media = new MARMediaStore(path.join(opts.dataDir, 'media'));
  let proxy: MAROpenAIProxy | undefined;
  let proxyInfo: { url: string; upstream: string } | undefined;
  let saveQueue: Promise<unknown> = Promise.resolve();
  const persist = () => {
    const run = saveQueue.then(() => storage.save(store.exportState()));
    saveQueue = run.catch(() => undefined);
    return run;
  };

  const send = (res: http.ServerResponse, status: number, body: unknown) => {
    const data = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    res.end(data);
  };
  const readJson = async (req: http.IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = [];
    let n = 0;
    for await (const c of req) {
      n += (c as Buffer).length;
      if (n > MAX_JSON) throw new ModelError(413, 'corps trop gros');
      chunks.push(c as Buffer);
    }
    try {
      const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error();
      return v as Record<string, unknown>;
    } catch {
      throw new ModelError(400, 'JSON invalide');
    }
  };


  // --- Export / vérification d'un fichier .mar ------------------------------------------------------------------
  const MAX_EXPORT_BYTES = 256 * 2 ** 20;
  const readBody = async (req: http.IncomingMessage, limit: number): Promise<Buffer> => {
    const chunks: Buffer[] = [];
    let n = 0;
    for await (const c of req) {
      n += (c as Buffer).length;
      if (n > limit) throw new ModelError(413, 'fichier trop gros');
      chunks.push(c as Buffer);
    }
    return Buffer.concat(chunks);
  };

  const server = http.createServer(async (req, res) => {
    try {
      const host = (req.headers.host ?? '').replace(/:\d+$/, '');
      if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) return send(res, 403, { error: 'hôte refusé', code: 'host-refused' });
      const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
      const method = req.method ?? 'GET';
      if (method !== 'GET' && method !== 'HEAD') {
        if (req.headers['x-mar-app'] !== '1') return send(res, 403, { error: 'en-tête x-mar-app requis', code: 'app-header-required' });
        const origin = req.headers.origin;
        if (origin !== undefined && origin !== `http://${req.headers.host}`) return send(res, 403, { error: 'origine refusée', code: 'origin-refused' });
      }

      if (method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': CSP });
        return void res.end(html);
      }
      if (method === 'GET' && url.pathname === '/i18n.js') {
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'content-security-policy': CSP, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        return void res.end(i18nJs);
      }
      if (method === 'GET' && url.pathname === '/app.js') {
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'content-security-policy': CSP, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        return void res.end(appJs);
      }

      if (method === 'GET' && url.pathname === '/api/status') {
        let ollama = false;
        try { ollama = (await doFetch(`${opts.ollamaUrl}/api/tags`, { signal: AbortSignal.timeout(3000) })).ok; } catch { /* injoignable */ }
        return send(res, 200, { ollama, ollamaUrl: opts.ollamaUrl, regulated: Boolean(opts.hmacKey), windowSize: opts.windowSize, windowMin: MAR_MIN_WINDOW, windowMax: MAR_MAX_WINDOW, rag: resolved().engine !== 'none', ragEngine: resolved().engine });
      }

      if (method === 'GET' && url.pathname === '/api/stats') {
        const range = parseRange(url.searchParams.get('range') ?? 'today');
        if (!range) return send(res, 400, { error: 'période inconnue : today, week, month ou all', code: 'bad-range' });
        const { tours, skipped } = statsLog.views(range);
        return send(res, 200, statsView(range, tours, skipped));
      }
      if (method === 'GET' && url.pathname === '/api/stats/tours') {
        const range = parseRange(url.searchParams.get('range') ?? 'week');
        if (!range) return send(res, 400, { error: 'période inconnue : today, week, month ou all', code: 'bad-range' });
        const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') ?? 50) || 50));
        const { tours } = statsLog.views(range);
        return send(res, 200, { tours: tours.slice(-limit).reverse().map(tourView) });
      }
      const stour = /^\/api\/stats\/tour\/([0-9a-f]{64})$/.exec(url.pathname);
      if (method === 'GET' && stour) {
        const t = statsLog.tour(stour[1]);
        if (!t) return send(res, 404, { error: 'tour introuvable', code: 'tour-not-found' });
        return send(res, 200, tourView(t));
      }
      if (method === 'POST' && url.pathname === '/api/stats/feedback') {
        const b = await readJson(req);
        const tourId = typeof b.tourId === 'string' ? b.tourId : '';
        if (!/^[0-9a-f]{64}$/.test(tourId) || (b.vote !== 'up' && b.vote !== 'down')) return send(res, 400, { error: 'retour invalide : un pouce haut ou bas sur un tour', code: 'bad-vote' });
        if (!statsLog.hasTour(tourId)) return send(res, 404, { error: 'tour introuvable', code: 'tour-not-found' });
        statsLog.append({ kind: 'feedback', tourId, vote: b.vote, ts: new Date().toISOString() });
        return send(res, 200, { ok: true });
      }

      if (method === 'GET' && url.pathname === '/api/settings') {
        return send(res, 200, settingsView());
      }
      if (method === 'PUT' && url.pathname === '/api/settings') {
        const body = await readJson(req);
        let patch: Partial<AppSettings>;
        try { patch = parseSettingsPatch(body); } catch (err) { if (err instanceof SettingsError) return send(res, 400, { error: err.message, code: err.code, params: err.params }); throw err; }
        const next = { ...settings, ...patch };
        if (patch.rag !== undefined) {
          const option = ragOptions(ragEnv(), next.mode).find((o) => o.id === patch.rag);
          if (option && !option.available) return send(res, 409, { error: ragUnavailableReason(patch.rag), code: 'rag-unavailable' });
        }
        try { await saveSettings(next); } catch (err) { const h = humanError(err, { dir: opts.dataDir }); return send(res, 500, { error: h.message, kind: h.kind, params: { dir: ` (${opts.dataDir})` } }); }
        settings = next;
        return send(res, 200, settingsView());
      }

      // --- Recherche sémantique : état, configuration (validation puis enregistrement), indexation, effacement, mode ---------
      if (method === 'GET' && url.pathname === '/api/rag/embeddings/status') {
        return send(res, 200, await semanticStatus());
      }
      if (method === 'POST' && url.pathname === '/api/rag/embeddings/config') {
        const body = await readJson(req);
        if (body.backend !== 'onnx' && body.backend !== 'ollama') {
          return send(res, 400, { error: 'Moteur d’embeddings inconnu.', code: 'embed-backend-unknown' });
        }
        try {
          // Modèle local : il doit être présent, complet, et son moteur doit démarrer. Ollama : une adresse et un modèle, testés.
          let cfg: OllamaEmbedSettings | undefined;
          let embeddings: MAREmbeddings;
          if (body.backend === 'onnx') {
            embeddings = onnxEmbeddings();
          } else {
            cfg = {
              url: normalizeOllamaUrl(typeof body.url === 'string' ? body.url : ''),
              model: typeof body.model === 'string' ? body.model.trim() : '',
            };
            if (cfg.model === '') throw new MAREmbeddingsError('indiquez le nom du modèle d’embeddings (par exemple nomic-embed-text)', 'model-missing', { model: '' });
            embeddings = ollamaEmbeddings(cfg, 10_000);
          }
          const fp = await embeddings.describe();
          if (body.dryRun === true) return send(res, 200, { ok: true, fingerprint: fp.fingerprint, dimensions: fp.dimensions });
          const keptOllama = cfg ?? settings.semantic?.ollama;
          const next: AppSettings = { ...settings, semantic: { mode: settings.semantic?.mode ?? 'hybrid', backend: body.backend, ...(keptOllama ? { ollama: keptOllama } : {}) } };
          try { await saveSettings(next); } catch (err) { const h = humanError(err, { dir: opts.dataDir }); return send(res, 500, { error: h.message, kind: h.kind, params: { dir: ` (${opts.dataDir})` } }); }
          settings = next;
          buildEngines(body.backend === 'onnx' ? embeddings : ollamaEmbeddings(cfg!));
          semanticReady = true;
          semanticFingerprint = fp.fingerprint;
          semanticDimensions = fp.dimensions;
          semanticValidation = undefined;
          return send(res, 200, { ok: true, fingerprint: fp.fingerprint, dimensions: fp.dimensions, status: await semanticStatus() });
        } catch (err) {
          if (err instanceof MAREmbeddingsError) { const e = embedErr(err); return send(res, 409, { error: e.error, code: e.code, params: e.params }); }
          throw err;
        }
      }
      if (method === 'POST' && url.pathname === '/api/rag/embeddings/index') {
        if (!engines || !semanticReady) return send(res, 409, { error: 'Activez d’abord la recherche sémantique.', code: 'embed-not-configured' });
        if (indexJob.running) return send(res, 409, { error: 'Une indexation est déjà en cours.', code: 'embed-index-busy' });
        indexJob = { running: true, done: 0, total: 0 };
        void engines.hybrid.indexAll(store, store.tabs(), (p) => { indexJob = { ...indexJob, done: p.done, total: p.total }; })
          .then((result) => { indexJob = { running: false, done: indexJob.total, total: indexJob.total, result }; })
          .catch((err) => { indexJob = { running: false, done: indexJob.done, total: indexJob.total, error: embedErr(err) }; });
        return send(res, 202, { started: true });
      }
      if (method === 'POST' && url.pathname === '/api/rag/embeddings/clear') {
        if (indexJob.running) return send(res, 409, { error: 'Une indexation est en cours : attendez sa fin.', code: 'embed-index-busy' });
        try { await vectorStore.clearAll(); } catch (err) { return send(res, 500, embedErr(err)); }
        indexJob = { running: false, done: 0, total: 0 };
        return send(res, 200, await semanticStatus());
      }
      if (method === 'POST' && url.pathname === '/api/rag/embeddings/mode') {
        const body = await readJson(req);
        const requested = body.mode;
        if (requested !== 'fts5' && requested !== 'semantic' && requested !== 'hybrid') {
          return send(res, 400, { error: 'Mode inconnu : choisissez « fts5 », « semantic » ou « hybrid ».', code: 'embed-mode-unknown' });
        }
        let next: AppSettings;
        if (requested === 'fts5') {
          next = { ...settings, rag: 'classique' };
        } else {
          const backend = activeBackend();
          if (!semanticReady || backend === undefined) return send(res, 409, { error: 'Activez d’abord la recherche sémantique.', code: 'embed-not-configured' });
          const semMode = requested as SemanticMode;
          next = { ...settings, rag: 'intelligent', semantic: { mode: semMode, backend, ...(semanticConfig() ? { ollama: semanticConfig()! } : {}) } };
        }
        try { await saveSettings(next); } catch (err) { const h = humanError(err, { dir: opts.dataDir }); return send(res, 500, { error: h.message, kind: h.kind, params: { dir: ` (${opts.dataDir})` } }); }
        settings = next;
        return send(res, 200, await semanticStatus());
      }

      if (method === 'GET' && url.pathname === '/api/models') {
        let engine: { name: string; size?: number }[] = [];
        let error: string | undefined;
        try {
          const r = await doFetch(`${opts.ollamaUrl}/api/tags`, { signal: AbortSignal.timeout(5000) });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          engine = ((await r.json()) as { models?: { name: string; size?: number }[] }).models ?? [];
        } catch (err) {
          error = `Ollama injoignable (${(err as Error).message})`;
        }
        return send(res, 200, { engine, uploaded: await library.list(), error, ...(error ? { code: 'ollama-unreachable' } : {}) });
      }

      if (method === 'POST' && url.pathname === '/api/models/upload') {
        const file = url.searchParams.get('name') ?? '';
        const entry = await library.upload(file, req, url.searchParams.get('sha256')?.toLowerCase() ?? undefined);
        return send(res, 201, entry);
      }

      if (method === 'POST' && url.pathname === '/api/models/register') {
        const b = await readJson(req);
        const file = String(b.file ?? '');
        const name = String(b.name ?? file.replace(/\.gguf$/, '').toLowerCase().replace(/[^a-z0-9._-]/g, '-'));
        await library.register(file, name, opts.ollamaUrl, doFetch);
        return send(res, 200, { ok: true, model: name });
      }

      if (method === 'GET' && url.pathname === '/api/window-check') {
        const size = Number(url.searchParams.get('size'));
        try { assertWindowSize(size); } catch { return send(res, 400, { error: windowRangeMessage(), ...windowRangeCode }); }
        return send(res, 200, checkWindowSize(size));
      }

      if (method === 'GET' && url.pathname === '/api/sessions') {
        const ids = Object.keys(store.exportState().pointers).filter((id) => !id.startsWith('lib-')); // les bibliothèques de documents ne sont pas des conversations
        return send(res, 200, { sessions: ids.map((id) => ({ id, title: titleOf(id), depth: store.headOf(id)?.depth ?? 0 })) });
      }


      // --- Mémoire : fichier .mar (export, import, vérification) ---------------------------------------------------
      if (method === 'GET' && url.pathname === '/api/memory/scan') {
        const all = url.searchParams.get('all') === '1';
        const session = url.searchParams.get('session') ?? '';
        if (!all && !SESSION_RE.test(session)) return send(res, 400, { error: 'identifiant de session invalide', code: 'session-id-invalid' });
        try {
          const scan = marScanStore(store, all ? 'all' : [session]);
          return send(res, 200, { sessions: scan.sessions.length, messages: scan.messages, media: scan.media.length, images: scan.images });
        } catch (err) { return send(res, err instanceof MARFileError ? 404 : 409, { error: (err as Error).message }); }
      }
      // --- Glass Box : journal des tours et audit ---
      if (method === 'GET' && url.pathname === '/api/memory/turns') {
        const session = url.searchParams.get('session') ?? '';
        if (!SESSION_RE.test(session)) return send(res, 400, { error: 'identifiant de session invalide', code: 'session-id-invalid' });
        const chain = turnLog.verify(session);
        const turns = chain.ok ? turnLog.list(session).map((t) => ({ seq: t.seq, ts: t.ts, model: t.model ?? null, question: t.question, answer: t.output.text, sent: [...(t.input.system ? [{ role: 'system', content: String(t.input.system) }] : []), ...t.input.context.map((m) => ({ role: m.role, content: m.content })), { role: 'user', content: t.question }], windowSize: t.input.windowSize, checkpoint: t.checkpointHash, inputHash: t.inputHash, outputHash: t.outputHash, sealed: t.sealed })) : [];
        return send(res, 200, { session, ok: chain.ok, ...(chain.ok ? {} : { error: chain.error, at: chain.at }), turns });
      }
      if (method === 'POST' && url.pathname === '/api/memory/audit') {
        try {
          const out = await marExportFile(store, { sessions: 'all', agent: 'assistant', media, includeMedia: false });
          const dir = path.join(opts.dataDir, 'exports');
          await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
          const marPath = path.join(dir, 'memoire.mar');
          marWriteFile(marPath, out.bytes); // 0600, remplacement atomique : le .mar contient toute la mémoire
          const turns = new Map(turnLog.sessions().map((s) => [s, turnLog.list(s)]));
          const audit = marBuildAudit(marReadFile(out.bytes), out.bytes, turns, { fileName: 'memoire.mar' });
          const auditDir = path.join(dir, 'memoire.audit');
          fs.rmSync(auditDir, { recursive: true, force: true });
          marWriteAudit(auditDir, audit);
          const v = marVerifyAudit(auditDir, out.bytes);
          return send(res, 200, { ok: v.ok, ...(v.ok ? {} : { error: v.error }), file: marPath, auditDir, turns: audit.summary.turns, journaled: audit.summary.journaled, files: ['index.md', ...[...audit.files.keys()].filter((f) => f !== 'index.md'), 'audit.manifest.json'] });
        } catch (err) { return send(res, err instanceof MARFileError ? 404 : 409, { error: `audit refusé : ${(err as Error).message}`, code: 'audit-refused', params: { detail: (err as Error).message } }); }
      }
      if (method === 'GET' && url.pathname === '/api/memory/audit.zip') {
        const dir = path.join(opts.dataDir, 'exports', 'memoire.audit');
        if (!fs.existsSync(dir)) return send(res, 404, { error: "aucun audit : cliquez d'abord sur « Exporter l'audit »", code: 'audit-missing' });
        const entries: { name: string; data: Buffer }[] = [];
        const walk = (d: string, rel: string): void => { for (const f of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => byCodepoint(a.name, b.name))) { if (f.isDirectory()) walk(path.join(d, f.name), `${rel}${f.name}/`); else entries.push({ name: `memoire.audit/${rel}${f.name}`, data: fs.readFileSync(path.join(d, f.name)) }); } };
        walk(dir, '');
        const zip = zipWrite(entries);
        res.writeHead(200, { 'content-type': 'application/zip', 'content-disposition': 'attachment; filename="memoire.audit.zip"', 'content-length': String(zip.length), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        return void res.end(zip);
      }
      if (method === 'GET' && url.pathname === '/api/memory/export') {
        const all = url.searchParams.get('all') === '1';
        const session = url.searchParams.get('session') ?? '';
        if (!all && !SESSION_RE.test(session)) return send(res, 400, { error: 'identifiant de session invalide', code: 'session-id-invalid' });
        try {
          const out = await marExportFile(store, { sessions: all ? 'all' : [session], agent: 'assistant', media, includeMedia: url.searchParams.get('media') === '1' });
          res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${out.defaultName}"`, 'content-length': String(out.bytes.length), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
          return void res.end(out.bytes);
        } catch (err) { return send(res, err instanceof MARFileError ? 404 : 409, { error: `export refusé : ${(err as Error).message}`, code: 'export-refused', params: { detail: (err as Error).message } }); }
      }
      if (method === 'POST' && url.pathname === '/api/memory/import') {
        const onConflict = url.searchParams.get('onConflict') === 'keep' ? 'keep' : 'abort';
        const bytes = await readBody(req, MAX_EXPORT_BYTES);
        try {
          const r = await marImportFile(bytes, { store, media, onConflict });
          if (!r.dryRun && r.messagesAdded > 0) { titles.clear(); await persist(); }
          return send(res, 200, { ok: true, imported: r.imported, messagesAdded: r.messagesAdded, kept: r.conflicts.length, missingMedia: r.media.missing.length, sessions: r.sessions.map((x) => ({ id: x.id, status: x.status })) });
        } catch (err) {
          if (err instanceof MARFileError) {
            const conflict = /existe déjà ici avec un historique différent/.test(err.message);
            return send(res, conflict ? 409 : 422, { ok: false, error: err.message, conflict, ...(conflict ? { code: 'import-conflict' } : {}) });
          }
          throw err;
        }
      }

      // --- Proxy OpenAI ----------------------------------------------------------------------------------------------
      if (method === 'GET' && url.pathname === '/api/proxy') {
        return send(res, 200, { active: proxy !== undefined, url: proxyInfo?.url ?? null, upstream: proxyInfo?.upstream ?? opts.proxyUpstream ?? `${opts.ollamaUrl}/v1`, keyConfigured: Boolean(opts.proxyApiKey), windowSize: opts.windowSize });
      }
      if (method === 'POST' && url.pathname === '/api/proxy/start') {
        if (proxy) return send(res, 200, { active: true, url: proxyInfo!.url });
        const upstream = (opts.proxyUpstream ?? `${opts.ollamaUrl}/v1`).replace(/\/+$/, '');
        const p = new MAROpenAIProxy({
          store, upstreamUrl: upstream, apiKey: opts.proxyApiKey, windowSize: opts.windowSize, rag: ragRouter, recentMessages: RAG_RECENT, fetch: doFetch,
          onEvent: (e) => { if (e.type === 'turn' && e.sealed) { titles.clear(); void persist(); } }
        });
        try { const l = await p.listen(opts.proxyPort ?? 8080); proxy = p; proxyInfo = { url: l.url, upstream }; }
        catch (err) { const h = humanError(err, { port: opts.proxyPort ?? 8080 }); return send(res, 409, { error: h.message, kind: h.kind, params: { port: opts.proxyPort ?? 8080 } }); }
        return send(res, 200, { active: true, url: proxyInfo!.url });
      }
      if (method === 'POST' && url.pathname === '/api/proxy/stop') {
        if (proxy) { await proxy.close(); proxy = undefined; proxyInfo = undefined; }
        return send(res, 200, { active: false });
      }

      const ex = /^\/api\/sessions\/([^/]+)\/(export|proof)$/.exec(url.pathname);
      if (method === 'GET' && ex) {
        const id = decodeURIComponent(ex[1]);
        if (!SESSION_RE.test(id)) return send(res, 400, { error: 'identifiant de session invalide', code: 'session-id-invalid' });
        let built: ReturnType<typeof marExportArchive>;
        try { built = marExportArchive(store, id); } catch (err) { return send(res, 409, { error: `export refusé : ${(err as Error).message}`, code: 'export-refused', params: { detail: (err as Error).message } }); }
        if (!built) return send(res, 404, { error: 'session vide ou inconnue', code: 'session-empty' });
        const isProof = ex[2] === 'proof';
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-disposition': `attachment; filename="${id}${isProof ? '.mar.proof.json' : '.mar'}"`, 'cache-control': 'no-store' });
        return void res.end(JSON.stringify(isProof ? built.proof : built.archive));
      }

      if (method === 'POST' && url.pathname === '/api/verify') {
        const expected = url.searchParams.get('head') ?? undefined;
        if (expected !== undefined && !/^[0-9a-f]{64}$/.test(expected)) return send(res, 400, { error: 'empreinte attendue invalide (64 hexadécimaux)', code: 'sha-invalid' });
        const bytes = await readBody(req, MAX_EXPORT_BYTES);
        if (bytes.subarray(0, 2).toString() === 'PK') return send(res, 200, marVerifyFile(bytes)); // nouveau fichier .mar (archive)
        return send(res, 200, marVerifyArchive(bytes, expected)); // ancien format JSON
      }

      const m = /^\/api\/sessions\/([^/]+)$/.exec(url.pathname);
      if (method === 'GET' && m) {
        const id = decodeURIComponent(m[1]);
        if (!SESSION_RE.test(id)) return send(res, 400, { error: 'identifiant de session invalide', code: 'session-id-invalid' });
        const head = store.headOf(id);
        if (!head) return send(res, 200, { id, messages: [], verified: true, head: null });
        try {
          const messages = store.fullHistory(id).map(decodeMessage); // chaîne + racines Merkle revérifiées
          return send(res, 200, { id, messages, verified: true, head: { depth: head.depth, hash: head.hash } });
        } catch (err) {
          return send(res, 200, { id, messages: [], verified: false, error: (err as Error).message });
        }
      }

      if (method === 'POST' && url.pathname === '/api/chat') {
        const b = await readJson(req);
        const session = String(b.session ?? '');
        const model = String(b.model ?? '');
        const message = typeof b.message === 'string' ? b.message : '';
        if (!SESSION_RE.test(session)) return send(res, 400, { error: 'identifiant de session invalide', code: 'session-id-invalid' });
        if (store.headOf(session) === undefined) { // session nouvelle : minuscules et sans collision de casse
          try { assertNewSession(session, store.tabs()); } catch (err) {
            if (err instanceof SessionNameError) return send(res, err.code === 'invalid' ? 400 : 409, { error: err.message });
            throw err;
          }
        }
        if (model.length === 0 || model.length > 200) return send(res, 400, { error: 'modèle manquant', code: 'model-missing' });
        if (message.length === 0 || message.length > MAX_MESSAGE_CHARS) return send(res, 400, { error: `message vide ou trop long (max ${MAX_MESSAGE_CHARS})`, code: 'message-too-long', params: { max: MAX_MESSAGE_CHARS } });
        let windowSize = opts.windowSize;
        const auto = b.auto === true && b.windowSize === undefined && opts.autoWindow !== false;
        if (auto) windowSize = marSuggestWindow({ text: message, documents: 0, history: (store.headOf(session)?.depth ?? -1) + 1 }).windowSize;
        if (b.windowSize !== undefined) {
          try { windowSize = assertWindowSize(b.windowSize); } catch { return send(res, 400, { error: windowRangeMessage(), ...windowRangeCode }); }
        }
        if (busy.has(session)) return send(res, 409, { error: 'un tour est déjà en cours sur cette session', code: 'turn-busy' });
        busy.add(session);
        try {
          // Une instance par requête : elle repart de la tête du store, jamais d'un état d'agent périmé.
          const warnings: string[] = [];
          const mar = new MAROllama({ model, baseUrl: opts.ollamaUrl, windowSize, rag: ragRouter, recentMessages: RAG_RECENT, store, fetch: doFetch, onWarning: (w) => warnings.push(w),
            onTurn: (e) => { // Glass Box : l'entrée réellement envoyée, la sortie, le checkpoint, le modèle
              const ctx = e.sent.slice(e.sent.length - e.contextCount - 1, -1).map((m) => ({ role: m.role, content: m.content, origin: 'recent' as const }));
              turnLog.append({ session: e.tabId, ts: new Date().toISOString(), dialect: 'direct', model: e.model, parentHash: e.parentHash, checkpointHash: e.checkpoint.hash, question: e.userText,
                input: { system: e.sent[0]?.role === 'system' ? marRedactBinary(e.sent[0].content) : null, context: ctx, tail: { role: 'user', content: e.userText }, windowSize: e.windowSize, ...(e.rag ? { rag: e.rag } : {}) },
                output: { text: e.reply, toolCalls: [] } });
            } });
          const t0 = Date.now();
          const turn = await mar.chat(session, message);
          titleOf(session);
          try { // une statistique ne bloque jamais une réponse
            const historyChars = store.fullHistory(session).reduce((n, m) => n + decodeMessage(m).content.length, 0);
            statsLog.append(tourFromTurn({ id: turn.checkpoint.hash, ts: new Date(), prefill: turn.promptTokens, decode: turn.completionTokens, historyChars, totalMs: Date.now() - t0, rag: turn.rag }));
          } catch { /* journal de statistiques indisponible : la réponse part quand même */ }
          let saved = true;
          try { await persist(); } catch { saved = false; }
          return send(res, 200, {
            text: turn.text, depth: turn.checkpoint.depth, hash: turn.checkpoint.hash,
            promptTokens: turn.promptTokens, windowSize, warnings, rag: turn.rag, contextMessages: turn.contextMessages, totalMessages: turn.totalMessages,
            saved, ...(saved ? {} : { warning: "le tour est scellé en mémoire mais l'écriture sur disque a échoué" })
          });
        } finally {
          busy.delete(session);
        }
      }

      return send(res, 404, { error: 'introuvable', code: 'not-found' });
    } catch (err) {
      if (err instanceof ModelError) return send(res, err.status, { error: err.message, ...(err.code ? { code: err.code, params: err.params } : {}) });
      if (process.env.MAR_APP_DEBUG === '1') console.error(err); // trace technique pour le développeur, jamais à l'écran
      const h = humanError(err);
      return send(res, h.kind === 'engine-unreachable' || h.kind === 'engine-error' ? 502 : 500, { error: h.message, kind: h.kind });
    }
  });
  server.on('close', () => { void proxy?.close(); classique?.close(); });
  // L'index Classique est libéré dès que l'arrêt est demandé, sans attendre la fin des connexions : l'événement 'close'
  // arrive trop tard, et Windows refuse de supprimer le dossier de données tant que le fichier reste ouvert.
  const serverClose = server.close.bind(server);
  server.close = ((callback?: (err?: Error) => void) => { classique?.close(); return serverClose(callback); }) as typeof server.close;
  return server;
}

/** `--window-size=4000` en ligne de commande, sinon MAR_WINDOW_SIZE (ou l'ancien MAR_BUDGET), sinon 4000. */
function windowFromEnv(): number {
  const flag = process.argv.find((a) => a.startsWith('--window-size='));
  return Number(flag ? flag.split('=')[1] : (process.env.MAR_WINDOW_SIZE ?? process.env.MAR_BUDGET ?? MAR_DEFAULT_WINDOW));
}

/** MAR_APP_RAG=./plugins/example-rag.ts : module dont l'export par défaut est une classe (ou un objet) MAR_RAG_Interface. */
async function ragFromEnv(): Promise<MAR_RAG_Interface | undefined> {
  const file = process.env.MAR_APP_RAG;
  if (!file) return undefined;
  const mod = await import(pathToFileURL(path.resolve(file)).href);
  const exported = mod.default ?? mod.rag;
  const rag = typeof exported === 'function' ? new exported() : exported;
  if (typeof rag?.search !== 'function') throw new Error(`MAR_APP_RAG : ${file} doit exporter par défaut un objet ou une classe avec search(query, maxTokens)`);
  return rag;
}

async function main() {
  const port = Number(process.env.MAR_APP_PORT ?? 8787);
  const server = await createApp({
    dataDir: process.env.MAR_APP_DATA ?? './data/app',
    ollamaUrl: process.env.OLLAMA_URL ?? 'http://localhost:11434',
    windowSize: assertWindowSize(windowFromEnv()),
    rag: await ragFromEnv(),
    onnxModelDir: process.env.MAR_ONNX_MODEL_DIR || undefined,
    hmacKey: process.env.MAR_HMAC_KEY,
    proxyApiKey: process.env.MAR_PROXY_UPSTREAM ? (process.env.MAR_UPSTREAM_API_KEY ?? process.env.OPENAI_API_KEY) : undefined, // sans API cible choisie, le proxy vise Ollama : aucune clé à envoyer
    proxyUpstream: process.env.MAR_PROXY_UPSTREAM,
    proxyPort: Number(process.env.MAR_PROXY_PORT ?? 8080),
    maxModelBytes: Number(process.env.MAR_APP_MAX_MODEL_GB ?? 100) * 2 ** 30
  });
  server.listen(port, '127.0.0.1', () => console.log(`MAR App : http://127.0.0.1:${port}  (Ollama : ${process.env.OLLAMA_URL ?? 'http://localhost:11434'})`));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
