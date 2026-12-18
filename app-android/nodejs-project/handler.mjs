// Gestionnaire du moteur MAR embarqué : pur (pas de canal, pas d'import du SDK), donc testable avec le vrai SDK depuis Node.
// `sdk` : l'export du paquet mar-protocol. `dataDir` : dossier privé de l'application.
// Options :
//  - modelDir : dossier du modèle sémantique embarqué (celui qui contient manifest.json). Absent ou sans manifeste : pas de recherche sémantique.
//  - emit(event, data) : canal de progression pendant l'indexation (événement « mar:progress », { done, total }).
//  - embeddingsLoader : chargeur du moteur ONNX. Absent en production (le SDK charge @huggingface/transformers) ; les tests le remplacent.
import * as fs from 'node:fs';
import * as path from 'node:path';

const MAX_B64 = 400 * 1024 * 1024;
/** Progression envoyée à l'interface au plus toutes les 250 ms, et toujours à la fin. */
const PROGRESS_EVERY_MS = 250;
/** Message affiché quand le modèle n'est pas dans cette version de l'app. Il dit quoi faire, sans jargon. */
export const SEMANTIC_MISSING = "le modèle sémantique n'est pas installé dans cette version de l'app : la recherche par mots reste disponible";
const fail = (m) => { const e = new Error(m); e.expected = true; throw e; };

/** Taille totale d'un dossier, en octets (0 s'il n'existe pas). */
function dirBytes(dir) {
  if (!fs.existsSync(dir)) return 0;
  let n = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    n += e.isDirectory() ? dirBytes(p) : fs.statSync(p).size;
  }
  return n;
}

export function createHandler(sdk, dataDir, { nodeVersion = process.versions.node, sqliteAvailable, modelDir, emit, embeddingsLoader, onWarning = () => {} } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const store = new sdk.MARDiskStore({ dir: path.join(dataDir, 'store') });
  const media = new sdk.MARMediaStore(path.join(dataDir, 'store', 'media'));
  const turnLog = new sdk.MARTurnLog(path.join(dataDir, 'store', 'turns'));
  let proxy = null; let status = { running: false };

  const hasSqlite = () => {
    if (sqliteAvailable !== undefined) return sqliteAvailable;
    try { new sdk.MARLocalRag(); return true; } catch { return false; }
  };
  const bytesOf = (p) => {
    if (typeof p?.base64 !== 'string' || p.base64.length > MAX_B64) fail('fichier absent ou trop gros');
    return Buffer.from(p.base64, 'base64');
  };

  // --- recherche sémantique : le modèle est-il embarqué ? une seule instance, pour que l'indexation et les requêtes partagent la même file ---
  const ragDir = path.join(dataDir, 'rag', 'embeddings');
  const modelReady = () => modelDir !== undefined && fs.existsSync(path.join(modelDir, 'manifest.json'));
  let semantic = null;
  const semanticRag = () => {
    if (!modelReady()) fail(SEMANTIC_MISSING);
    if (semantic === null) {
      const embeddings = new sdk.MAREmbeddingsOnnx({ modelDir, loader: embeddingsLoader, onWarning });
      semantic = new sdk.MARSemanticRag({
        embeddings, storage: new sdk.MARVectorStore({ dir: ragDir }), store, hybrid: hasSqlite() ? new sdk.MARLocalRag() : undefined,
      });
    }
    return semantic;
  };

  const methods = {
    capabilities: async () => ({ nodeVersion, sqliteFts: hasSqlite(), embeddings: modelReady() }),
    proxyStatus: async () => status,
    async startProxy(cfg) {
      if (proxy) fail('le proxy est déjà démarré');
      if (!Number.isInteger(cfg?.port) || cfg.port < 1024 || cfg.port > 65535) fail('port invalide');
      let rag;
      if (cfg.rag === 'light') { if (!hasSqlite()) fail('recherche légère indisponible : node:sqlite absent (Node ≥ 22.5 requis)'); rag = new sdk.MARLocalRag(); }
      else if (cfg.rag === 'semantic') rag = semanticRag();
      const p = new sdk.MAROpenAIProxy({
        store, upstreamUrl: cfg.upstreamUrl, apiKey: cfg.apiKey, windowSize: cfg.windowSize, autoWindow: cfg.autoWindow === true, rag, turnLog,
        ...(cfg.rag === 'npc' ? { defaultSession: cfg.npcEntityId } : {}), onWarning: () => {}
      });
      try { const l = await p.listen(cfg.port, '127.0.0.1'); proxy = p; status = { running: true, port: l.port, url: `http://127.0.0.1:${l.port}/v1` }; }
      catch (e) { fail(`démarrage impossible : ${e.message}`); }
      return status;
    },
    async stopProxy() { if (proxy) { await proxy.close(); proxy = null; } status = { running: false }; return status; },
    async exportMar() {
      const r = await sdk.marExportFile(store, { sessions: 'all', agent: 'mar-android', media, includeMedia: true });
      return { base64: Buffer.from(r.bytes).toString('base64') };
    },
    async verifyMar(p) {
      const v = sdk.marVerifyFile(bytesOf(p));
      return v.ok ? { ok: true, sessions: v.sessions.length, messages: v.messages } : { ok: false, error: v.error };
    },
    async importMar(p) {
      try { const r = await sdk.marImportFile(bytesOf(p), { store, media, onConflict: 'abort' }); return { imported: r.imported, messagesAdded: r.messagesAdded }; }
      catch (e) { fail(e.message); }
    },
    /** État de l'index sémantique : passages indexés, indexation à refaire si le modèle a changé, taille sur le disque. Ne charge pas le modèle. */
    async ragStatus() {
      const s = await semanticRag().status(store.tabs());
      return { indexed: s.indexed, invalid: s.invalid, reason: s.reason ?? null, bytes: dirBytes(ragDir) };
    },
    /** Indexe toutes les mémoires. Les passages déjà indexés sont sautés. Progression : événement « mar:progress ». */
    async ragIndex() {
      const rag = semanticRag();
      let last = 0;
      const progress = ({ done, total }) => {
        const now = Date.now();
        if (done === total || now - last >= PROGRESS_EVERY_MS) { last = now; emit?.('mar:progress', { done, total }); }
      };
      try {
        const r = await rag.indexAll(store, store.tabs(), progress);
        return { indexed: r.indexed, skipped: r.skipped, errors: r.errors };
      } catch (e) {
        fail(`indexation impossible : ${e?.message ?? e}`);
      }
    }
  };

  /** Traite une requête { id, method, params } et renvoie { id, ok, result | error }. Ne lève jamais. */
  return async function handle(req) {
    const id = req?.id;
    const fn = typeof req?.method === 'string' && Object.hasOwn(methods, req.method) ? methods[req.method] : null;
    if (!fn) return { id, ok: false, error: `méthode inconnue : ${String(req?.method).slice(0, 40)}` };
    try { return { id, ok: true, result: await fn(req.params ?? {}) }; }
    catch (e) { return { id, ok: false, error: e?.expected ? e.message : `erreur interne : ${e?.message ?? e}` }; }
  };
}
