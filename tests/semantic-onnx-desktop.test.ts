// Recherche sémantique locale (ONNX) côté bureau, sans réseau et sans @huggingface/transformers :
// sans modèle, rien n'est activé et le message dit quoi faire ; un moteur absent n'est jamais enregistré comme choix.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApp } from '../app/server.js';
import { removeTree } from '../src/portable.js';

const H = { 'x-mar-app': '1', 'content-type': 'application/json' };
const listen = (s: http.Server) => new Promise<string>((r) => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));
const post = (url: string, route: string, body: unknown) => fetch(`${url}${route}`, { method: 'POST', headers: H, body: JSON.stringify(body) });
type Status = { configured: boolean; backend: string | null; available: boolean; state: string; model: string | null };
const status = async (url: string) => (await (await fetch(`${url}/api/rag/embeddings/status`)).json()) as Status;

test('moteur local absent : rien n’est activé, le message dit quoi faire, rien n’est enregistré', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-onnx-'));
  const app = await createApp({
    dataDir: dir, ollamaUrl: 'http://127.0.0.1:9', windowSize: 4000, maxModelBytes: 1 << 20, proxyPort: 0,
    onnxModelDir: path.join(dir, 'models', 'absent'),
  });
  const url = await listen(app);
  try {
    const st = await status(url);
    assert.equal(st.configured, false); assert.equal(st.backend, null); assert.equal(st.available, false); assert.equal(st.state, 'not-configured');

    const dry = await post(url, '/api/rag/embeddings/config', { backend: 'onnx', dryRun: true });
    assert.equal(dry.status, 409);
    assert.equal(((await dry.json()) as { code: string }).code, 'embed-model-not-bundled');

    const save = await post(url, '/api/rag/embeddings/config', { backend: 'onnx' });
    assert.equal(save.status, 409, 'un moteur absent ne s’enregistre pas');
    assert.equal((await status(url)).configured, false, 'après l’échec : toujours rien d’activé');
    assert.equal(fsSync.existsSync(path.join(dir, 'settings.json')), false, 'aucun réglage écrit');

    const index = await post(url, '/api/rag/embeddings/index', {});
    assert.equal(index.status, 409, 'pas d’indexation sans moteur activé');
  } finally {
    app.closeAllConnections(); app.close();
    await removeTree(dir);
  }
});

test('modèle présent mais moteur absent sur ce poste : refus clair, jamais activé', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-onnx-'));
  const modelDir = path.join(dir, 'models', 'multilingual-e5-small');
  await fs.mkdir(modelDir, { recursive: true });
  await fs.writeFile(path.join(modelDir, 'config.json'), '{"fake":true}');
  await fs.writeFile(path.join(modelDir, 'manifest.json'), JSON.stringify({
    model: 'multilingual-e5-small', source: 'test', dtype: 'q8', dimensions: 384, files: [{ path: 'config.json', sha256: null }],
  }));
  const app = await createApp({
    dataDir: dir, ollamaUrl: 'http://127.0.0.1:9', windowSize: 4000, maxModelBytes: 1 << 20, proxyPort: 0, onnxModelDir: modelDir,
  });
  const url = await listen(app);
  try {
    const r = await post(url, '/api/rag/embeddings/config', { backend: 'onnx' });
    assert.equal(r.status, 409);
    const body = (await r.json()) as { code: string; error: string };
    assert.ok(['embed-engine-unavailable', 'embed-load-failed'].includes(body.code), `code inattendu : ${body.code}`);
    assert.equal((await status(url)).configured, false);
  } finally {
    app.closeAllConnections(); app.close();
    await removeTree(dir);
  }
});

test('réglage ancien (Ollama seul, sans moteur choisi) : reste Ollama au démarrage, sans toucher au modèle local', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-onnx-'));
  // Réglage écrit par une version précédente : un serveur Ollama configuré, aucun moteur choisi.
  await fs.writeFile(path.join(dir, 'settings.json'), JSON.stringify({
    mode: 'debutant', rag: 'classique', semantic: { mode: 'hybrid', ollama: { url: 'http://127.0.0.1:9', model: 'nomic-embed-text' } },
  }));
  const app = await createApp({
    dataDir: dir, ollamaUrl: 'http://127.0.0.1:9', windowSize: 4000, maxModelBytes: 1 << 20, proxyPort: 0,
    onnxModelDir: path.join(dir, 'models', 'absent'),
  });
  const url = await listen(app);
  try {
    const st = await status(url);
    assert.equal(st.backend, 'ollama', 'le réglage ancien reste Ollama');
    assert.equal(st.configured, true);
    assert.equal(st.state, 'unreachable', 'Ollama injoignable est signalé, sans erreur système');
    assert.equal(st.available, false);
  } finally {
    app.closeAllConnections(); app.close();
    await removeTree(dir);
  }
});
