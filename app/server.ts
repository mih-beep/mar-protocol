/**
 * MAR App : interface locale de référence pour MAR. Une application HÔTE : elle utilise le SDK, ne le modifie pas.
 *
 *   npm run app            puis ouvrir http://127.0.0.1:8787
 *
 * Variables : MAR_APP_PORT (8787), MAR_APP_DATA (./data/app), OLLAMA_URL (http://localhost:11434),
 *             MAR_BUDGET (2000 tokens estimés), MAR_HMAC_KEY (≥ 32 octets : état chiffré de MAC), MAR_APP_MAX_MODEL_GB (100).
 *
 * Sécurité : écoute 127.0.0.1 uniquement ; refuse les Host étrangers (DNS rebinding) ; toute écriture exige l'en-tête
 * `x-mar-app: 1` (une page web tierce ne peut pas l'envoyer sans pré-vol, qu'on ne répond jamais) et un Origin identique.
 * Pas d'authentification : c'est une application mono-utilisateur sur la machine locale. Ne l'exposez pas sur un réseau.
 */
import * as http from 'node:http';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MAROllama, MARContentStore, MARStorage, decodeMessage } from '../src/index.js';
import { ModelLibrary, ModelError } from './models.js';

export interface AppOptions {
  dataDir: string;
  ollamaUrl: string;
  budgetTokens: number;
  hmacKey?: string;
  maxModelBytes: number;
  fetch?: typeof fetch;
}

const SESSION_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_JSON = 1_000_000;
const MAX_MESSAGE_CHARS = 100_000;
const HERE = path.dirname(fileURLToPath(import.meta.url));

export async function createApp(opts: AppOptions): Promise<http.Server> {
  await fsp.mkdir(opts.dataDir, { recursive: true });
  const doFetch = opts.fetch ?? fetch;
  const storage = new MARStorage(path.join(opts.dataDir, 'sessions.json'), opts.hmacKey ? { hmacKey: opts.hmacKey, backup: true } : { backup: true });
  const store = new MARContentStore();
  const snap = await storage.load(); // lève si corrompu : on ne reprend jamais un état douteux
  if (snap) store.importState(snap);
  const library = new ModelLibrary(opts.dataDir, opts.maxModelBytes);
  const html = await fsp.readFile(path.join(HERE, 'public', 'index.html'));

  const titles = new Map<string, string>();
  const titleOf = (id: string): string => {
    if (!titles.has(id)) {
      const first = store.fullHistory(id).map(decodeMessage).find((m) => m.role === 'user');
      titles.set(id, (first?.content ?? id).slice(0, 60));
    }
    return titles.get(id)!;
  };
  const busy = new Set<string>();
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
  const EXPORT_FORMAT = 'MAR-EXPORT/1';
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
  /** Une session = sa chaîne de checkpoints + le contenu scellé de chacun. Refusé si la chaîne vivante ne se vérifie plus. */
  const buildExport = (id: string) => {
    const head = store.headOf(id);
    if (!head) return null;
    const messages = store.fullHistory(id).length; // lève si la chaîne ou un lot est altéré : on n'exporte pas un état douteux
    const checkpoints: Record<string, unknown> = {};
    const patches: Record<string, string[]> = {};
    for (let cp: ReturnType<typeof store.lookup> = head; cp; ) {
      checkpoints[cp.hash] = cp;
      patches[cp.hash] = [...(store.contentOf(cp.hash) ?? [])];
      const key: string | null = cp.parentHash ?? cp.parentSessionHash ?? null;
      cp = key === null ? undefined : store.lookup(key);
    }
    const file = { format: EXPORT_FORMAT, session: id, exportedAt: new Date().toISOString(), head: { hash: head.hash, depth: head.depth }, messages, state: { headHash: null, checkpoints, pointers: { [id]: head.hash }, patches } };
    const proof = { format: 'MAR-PROOF/1', session: id, exportedAt: file.exportedAt, head: file.head, messages };
    return { file, proof };
  };
  /** Vérifie un .mar dans un store VIDE : chaque checkpoint, chaque racine de Merkle et chaque maillon sont recalculés. */
  const verifyExport = (raw: Buffer, expectedHead?: string): { ok: boolean; [k: string]: unknown } => {
    let doc: any;
    try { doc = JSON.parse(raw.toString('utf8')); } catch { return { ok: false, error: "ce n'est pas un fichier .mar (JSON illisible)" }; }
    if (!doc || doc.format !== EXPORT_FORMAT || typeof doc.session !== 'string' || !SESSION_RE.test(doc.session) || typeof doc.state !== 'object' || doc.state === null) {
      return { ok: false, error: "ce n'est pas un fichier .mar de cette application (format inconnu)" };
    }
    try {
      const fresh = new MARContentStore();
      fresh.importState(doc.state);
      const head = fresh.headOf(doc.session);
      if (!head || Object.keys(doc.state.pointers).length !== 1) throw new Error('tête de session absente ou ambiguë');
      if (doc.head?.hash !== head.hash || doc.head?.depth !== head.depth) throw new Error("la tête annoncée ne correspond pas à la chaîne");
      const messages = fresh.fullHistory(doc.session).map(decodeMessage).length;
      if (expectedHead !== undefined && expectedHead !== head.hash) {
        return { ok: false, error: `cohérent en interne, mais la tête (${head.hash}) n'est pas celle attendue (${expectedHead}) : l'historique a pu être réécrit en entier`, head: head.hash, depth: head.depth, messages };
      }
      return { ok: true, session: doc.session, head: head.hash, depth: head.depth, messages, matchedExpectedHead: expectedHead !== undefined };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  };

  const server = http.createServer(async (req, res) => {
    try {
      const host = (req.headers.host ?? '').replace(/:\d+$/, '');
      if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) return send(res, 403, { error: 'hôte refusé' });
      const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
      const method = req.method ?? 'GET';
      if (method !== 'GET' && method !== 'HEAD') {
        if (req.headers['x-mar-app'] !== '1') return send(res, 403, { error: 'en-tête x-mar-app requis' });
        const origin = req.headers.origin;
        if (origin !== undefined && origin !== `http://${req.headers.host}`) return send(res, 403, { error: 'origine refusée' });
      }

      if (method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'" });
        return void res.end(html);
      }

      if (method === 'GET' && url.pathname === '/api/status') {
        let ollama = false;
        try { ollama = (await doFetch(`${opts.ollamaUrl}/api/tags`, { signal: AbortSignal.timeout(3000) })).ok; } catch { /* injoignable */ }
        return send(res, 200, { ollama, ollamaUrl: opts.ollamaUrl, regulated: Boolean(opts.hmacKey), budgetTokens: opts.budgetTokens });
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
        return send(res, 200, { engine, uploaded: await library.list(), error });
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

      if (method === 'GET' && url.pathname === '/api/sessions') {
        const ids = Object.keys(store.exportState().pointers);
        return send(res, 200, { sessions: ids.map((id) => ({ id, title: titleOf(id), depth: store.headOf(id)?.depth ?? 0 })) });
      }

      const ex = /^\/api\/sessions\/([^/]+)\/(export|proof)$/.exec(url.pathname);
      if (method === 'GET' && ex) {
        const id = decodeURIComponent(ex[1]);
        if (!SESSION_RE.test(id)) return send(res, 400, { error: 'identifiant de session invalide' });
        let built: ReturnType<typeof buildExport>;
        try { built = buildExport(id); } catch (err) { return send(res, 409, { error: `export refusé : ${(err as Error).message}` }); }
        if (!built) return send(res, 404, { error: 'session vide ou inconnue' });
        const isProof = ex[2] === 'proof';
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-disposition': `attachment; filename="${id}${isProof ? '.mar.proof.json' : '.mar'}"`, 'cache-control': 'no-store' });
        return void res.end(JSON.stringify(isProof ? built.proof : built.file));
      }

      if (method === 'POST' && url.pathname === '/api/verify') {
        const expected = url.searchParams.get('head') ?? undefined;
        if (expected !== undefined && !/^[0-9a-f]{64}$/.test(expected)) return send(res, 400, { error: 'empreinte attendue invalide (64 hexadécimaux)' });
        return send(res, 200, verifyExport(await readBody(req, MAX_EXPORT_BYTES), expected));
      }

      const m = /^\/api\/sessions\/([^/]+)$/.exec(url.pathname);
      if (method === 'GET' && m) {
        const id = decodeURIComponent(m[1]);
        if (!SESSION_RE.test(id)) return send(res, 400, { error: 'identifiant de session invalide' });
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
        if (!SESSION_RE.test(session)) return send(res, 400, { error: 'identifiant de session invalide' });
        if (model.length === 0 || model.length > 200) return send(res, 400, { error: 'modèle manquant' });
        if (message.length === 0 || message.length > MAX_MESSAGE_CHARS) return send(res, 400, { error: `message vide ou trop long (max ${MAX_MESSAGE_CHARS})` });
        if (busy.has(session)) return send(res, 409, { error: 'un tour est déjà en cours sur cette session' });
        busy.add(session);
        try {
          // Une instance par requête : elle repart de la tête du store, jamais d'un état d'agent périmé.
          const mar = new MAROllama({ model, baseUrl: opts.ollamaUrl, budgetTokens: opts.budgetTokens, store, fetch: doFetch });
          const turn = await mar.chat(session, message);
          titleOf(session);
          let saved = true;
          try { await persist(); } catch { saved = false; }
          return send(res, 200, {
            text: turn.text, depth: turn.checkpoint.depth, hash: turn.checkpoint.hash,
            promptTokens: turn.promptTokens, contextMessages: turn.contextMessages, totalMessages: turn.totalMessages,
            saved, ...(saved ? {} : { warning: "le tour est scellé en mémoire mais l'écriture sur disque a échoué" })
          });
        } finally {
          busy.delete(session);
        }
      }

      return send(res, 404, { error: 'introuvable' });
    } catch (err) {
      if (err instanceof ModelError) return send(res, err.status, { error: err.message });
      const msg = (err as Error).message ?? 'erreur';
      return send(res, /\[MAR-Ollama\]/.test(msg) ? 502 : 500, { error: msg });
    }
  });
  return server;
}

async function main() {
  const port = Number(process.env.MAR_APP_PORT ?? 8787);
  const server = await createApp({
    dataDir: process.env.MAR_APP_DATA ?? './data/app',
    ollamaUrl: process.env.OLLAMA_URL ?? 'http://localhost:11434',
    budgetTokens: Number(process.env.MAR_BUDGET ?? 2000),
    hmacKey: process.env.MAR_HMAC_KEY,
    maxModelBytes: Number(process.env.MAR_APP_MAX_MODEL_GB ?? 100) * 2 ** 30
  });
  server.listen(port, '127.0.0.1', () => console.log(`MAR App : http://127.0.0.1:${port}  (Ollama : ${process.env.OLLAMA_URL ?? 'http://localhost:11434'})`));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
