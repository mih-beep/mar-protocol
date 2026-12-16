// Gestionnaire du moteur MAR embarqué : pur (pas de canal, pas d'import du SDK), donc testable avec le vrai SDK depuis Node.
// `sdk` : l'export du paquet mar-protocol. `dataDir` : dossier privé de l'application.
import * as fs from 'node:fs';
import * as path from 'node:path';

const MAX_B64 = 400 * 1024 * 1024;
const fail = (m) => { const e = new Error(m); e.expected = true; throw e; };

export function createHandler(sdk, dataDir, { nodeVersion = process.versions.node, sqliteAvailable } = {}) {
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

  const methods = {
    capabilities: async () => ({ nodeVersion, sqliteFts: hasSqlite(), embeddings: false }),
    proxyStatus: async () => status,
    async startProxy(cfg) {
      if (proxy) fail('le proxy est déjà démarré');
      if (!Number.isInteger(cfg?.port) || cfg.port < 1024 || cfg.port > 65535) fail('port invalide');
      let rag;
      if (cfg.rag === 'light') { if (!hasSqlite()) fail('recherche légère indisponible : node:sqlite absent (Node ≥ 22.5 requis)'); rag = new sdk.MARLocalRag(); }
      else if (cfg.rag === 'semantic') fail("recherche sémantique indisponible dans ce build");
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
