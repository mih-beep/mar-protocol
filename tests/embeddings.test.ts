/**
 * Adaptateurs d'embeddings, sans réseau :
 *  - Ollama : un vrai serveur HTTP local joue le rôle d'Ollama (chaque panne a son code) ;
 *  - ONNX : le dossier du modèle est réel (manifeste, SHA-256), le moteur est un faux extracteur injecté.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { MAREmbeddingsError, cosine, ollamaPrefix } from '../src/embeddings.js';
import { MAREmbeddingsOllama, normalizeOllamaUrl } from '../src/embeddings-ollama.js';
import { MAREmbeddingsOnnx, type ExtractorLoader } from '../src/embeddings-onnx.js';
import { removeTree } from '../src/portable.js';

type Reply = { status?: number; json?: unknown; raw?: string; delayMs?: number };
type Sent = { model: string; prompt: string };

/** Faux serveur Ollama : répond selon la fonction donnée et garde chaque requête reçue. */
async function fakeOllama(reply: (body: Sent) => Reply) {
  const seen: Sent[] = [];
  const server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => {
      const body = JSON.parse(data || '{}') as Sent;
      seen.push(body);
      const r = reply(body);
      const send = () => {
        res.writeHead(r.status ?? 200, { 'content-type': 'application/json' });
        res.end(r.raw ?? JSON.stringify(r.json ?? {}));
      };
      if (r.delayMs) setTimeout(send, r.delayMs); else send();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}
const okVector = (): Reply => ({ json: { embedding: [0.1, 0.2, 0.3] } });
const isCode = (code: string) => (e: unknown) => e instanceof MAREmbeddingsError && e.code === code;

test('préfixes par modèle, similarité cosinus, dimensions incompatibles refusées', () => {
  assert.equal(ollamaPrefix('nomic-embed-text', 'query'), 'search_query: ');
  assert.equal(ollamaPrefix('nomic-embed-text', 'passage'), 'search_document: ');
  assert.equal(ollamaPrefix('mxbai-embed-large', 'passage'), '');
  assert.equal(ollamaPrefix('all-minilm', 'query'), '');
  assert.ok(Math.abs(cosine([1, 0], [1, 0]) - 1) < 1e-12);
  assert.equal(cosine([1, 0], [0, 1]), 0);
  assert.equal(cosine([0, 0], [1, 0]), 0, 'vecteur nul : score 0, pas de division par zéro');
  assert.throws(() => cosine([1, 0], [1, 0, 0]), isCode('bad-response'));
});

test('Ollama : URL normalisée ; identifiants et schémas non HTTP refusés', () => {
  assert.equal(normalizeOllamaUrl('http://127.0.0.1:11434/'), 'http://127.0.0.1:11434');
  assert.equal(normalizeOllamaUrl('http://127.0.0.1:11434/v1'), 'http://127.0.0.1:11434');
  assert.throws(() => normalizeOllamaUrl('ftp://127.0.0.1:11434'), isCode('bad-url'));
  assert.throws(() => normalizeOllamaUrl('http://utilisateur:motdepasse@127.0.0.1:11434'), isCode('bad-url'));
});

test('Ollama : empreinte, préfixes nomic (document puis requête), appels séquentiels', async () => {
  const srv = await fakeOllama(() => okVector());
  try {
    const emb = new MAREmbeddingsOllama({ url: srv.url, model: 'nomic-embed-text' });
    const fp = await emb.describe();
    assert.equal(fp.fingerprint, 'ollama:nomic-embed-text:3');
    assert.equal(fp.dimensions, 3);
    assert.equal(srv.seen[0].prompt, 'search_document: test', 'le test de description est un passage');
    assert.deepEqual(await emb.embed('bonjour', 'query'), [0.1, 0.2, 0.3]);
    assert.equal(srv.seen.at(-1)?.prompt, 'search_query: bonjour');
    assert.equal((await emb.embedBatch(['un', 'deux'])).length, 2);
    assert.equal(srv.seen.length, 4, 'describe + embed + deux textes du lot');
  } finally {
    await srv.close();
  }
});

test('Ollama : modèle absent → model-missing (404)', async () => {
  const srv = await fakeOllama(() => ({ status: 404, json: { error: 'model not found' } }));
  try {
    await assert.rejects(new MAREmbeddingsOllama({ url: srv.url, model: 'absent' }).describe(), isCode('model-missing'));
  } finally {
    await srv.close();
  }
});

test('Ollama : erreur serveur → http ; réponse non JSON → bad-response', async () => {
  const bad = await fakeOllama(() => ({ status: 500, json: { error: 'boom' } }));
  const junk = await fakeOllama(() => ({ raw: 'ceci n’est pas du JSON' }));
  try {
    await assert.rejects(new MAREmbeddingsOllama({ url: bad.url, model: 'nomic-embed-text' }).describe(), isCode('http'));
    await assert.rejects(new MAREmbeddingsOllama({ url: junk.url, model: 'nomic-embed-text' }).describe(), isCode('bad-response'));
  } finally {
    await bad.close();
    await junk.close();
  }
});

test('Ollama : délai dépassé → timeout', async () => {
  const srv = await fakeOllama(() => ({ ...okVector(), delayMs: 1000 }));
  try {
    await assert.rejects(new MAREmbeddingsOllama({ url: srv.url, model: 'nomic-embed-text', timeoutMs: 100 }).describe(), isCode('timeout'));
  } finally {
    await srv.close();
  }
});

test('Ollama : serveur arrêté → unreachable, sans plantage', async () => {
  const srv = await fakeOllama(() => okVector());
  const url = srv.url;
  await srv.close();
  await assert.rejects(new MAREmbeddingsOllama({ url, model: 'nomic-embed-text', timeoutMs: 2000 }).describe(), isCode('unreachable'));
});

test('Ollama : la dimension est figée au premier vecteur ; un changement est refusé', async () => {
  let n = 0;
  const srv = await fakeOllama(() => ({ json: { embedding: n++ === 0 ? [0.1, 0.2, 0.3] : [0.1, 0.2] } }));
  try {
    const emb = new MAREmbeddingsOllama({ url: srv.url, model: 'mxbai-embed-large' });
    await emb.describe();
    await assert.rejects(emb.embed('x', 'query'), isCode('bad-response'));
  } finally {
    await srv.close();
  }
});

test('Ollama : texte vide refusé avant tout appel réseau', async () => {
  const srv = await fakeOllama(() => okVector());
  try {
    const emb = new MAREmbeddingsOllama({ url: srv.url, model: 'nomic-embed-text' });
    await assert.rejects(emb.embed('   '), isCode('empty-text'));
    assert.equal(srv.seen.length, 0);
  } finally {
    await srv.close();
  }
});

// --- ONNX : dossier de modèle réel, moteur factice --------------------------------------------------------------------

const sha = (content: string) => createHash('sha256').update(content).digest('hex');

/** Écrit un modèle factice valide : manifeste avec SHA-256 pour chaque fichier. */
function writeModel(root: string): string {
  const dir = path.join(root, 'test-embed');
  fs.mkdirSync(path.join(dir, 'onnx'), { recursive: true });
  const files: Record<string, string> = { 'config.json': '{"hidden_size":3}', 'onnx/model_quantized.onnx': 'POIDS-V1' };
  for (const [p, c] of Object.entries(files)) fs.writeFileSync(path.join(dir, p), c);
  const manifest = {
    model: 'test-embed',
    source: 'local',
    dtype: 'q8',
    dimensions: 3,
    prefixes: { query: 'query: ', passage: 'passage: ' },
    files: Object.entries(files).map(([p, c]) => ({ path: p, sha256: sha(c) })),
  };
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  return dir;
}

/** Faux moteur : vecteur de 3 valeurs par texte ; garde les lots reçus. */
function fakeLoader() {
  const inputs: string[][] = [];
  const loader: ExtractorLoader = async () => async (texts) => {
    inputs.push([...texts]);
    return texts.map((t) => [t.length, 1, 0]);
  };
  return { loader, inputs };
}

test('ONNX local : empreinte des poids, préfixes du manifeste, lots de 8', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mar-onnx-'));
  try {
    const { loader, inputs } = fakeLoader();
    const emb = new MAREmbeddingsOnnx({ modelDir: writeModel(root), loader });
    const fp = await emb.describe();
    assert.match(fp.fingerprint, /^onnx:test-embed:3:[0-9a-f]{16}$/);
    assert.equal(fp.sha256, sha('POIDS-V1'));
    assert.equal(fp.dimensions, 3);
    inputs.length = 0;
    await emb.embed('bonjour', 'query');
    assert.deepEqual(inputs.at(-1), ['query: bonjour']);
    inputs.length = 0;
    const vectors = await emb.embedBatch(Array.from({ length: 10 }, (_, i) => `passage ${i}`), 'passage');
    assert.equal(vectors.length, 10);
    assert.deepEqual(inputs.map((b) => b.length), [8, 2]);
    assert.equal(inputs[0][0], 'passage: passage 0');
  } finally {
    removeTree(root);
  }
});

test('ONNX local : fichier modifié → model-changed, rien n’est calculé', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mar-onnx-'));
  try {
    const dir = writeModel(root);
    fs.writeFileSync(path.join(dir, 'config.json'), '{"hidden_size":999}');
    const { loader, inputs } = fakeLoader();
    await assert.rejects(new MAREmbeddingsOnnx({ modelDir: dir, loader }).describe(), isCode('model-changed'));
    assert.equal(inputs.length, 0);
  } finally {
    removeTree(root);
  }
});

test('ONNX local : fichier listé manquant → model-files-missing ; modèle non embarqué → model-not-bundled', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mar-onnx-'));
  try {
    const dir = writeModel(root);
    fs.rmSync(path.join(dir, 'onnx', 'model_quantized.onnx'));
    const { loader } = fakeLoader();
    await assert.rejects(new MAREmbeddingsOnnx({ modelDir: dir, loader }).describe(), isCode('model-files-missing'));
    // Pas de dossier, ou pas de manifeste : le modèle n'a pas été embarqué du tout.
    const empty = path.join(root, 'vide');
    fs.mkdirSync(empty);
    await assert.rejects(new MAREmbeddingsOnnx({ modelDir: empty, loader }).describe(), isCode('model-not-bundled'));
    await assert.rejects(new MAREmbeddingsOnnx({ modelDir: path.join(root, 'absent'), loader }).describe(), isCode('model-not-bundled'));
  } finally {
    removeTree(root);
  }
});

test('ONNX local : SHA-256 non épinglé → avertissement, pas de refus, empreinte réelle conservée', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mar-onnx-'));
  try {
    const dir = writeModel(root);
    const manifestPath = path.join(dir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { files: { path: string; sha256: string | null }[] };
    for (const f of manifest.files) f.sha256 = null;
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    const warnings: string[] = [];
    const { loader } = fakeLoader();
    const fp = await new MAREmbeddingsOnnx({ modelDir: dir, loader, onWarning: (m) => warnings.push(m) }).describe();
    assert.equal(fp.sha256, sha('POIDS-V1'), 'le SHA réel reste calculé pour l’empreinte');
    assert.equal(warnings.length, 2, 'un avertissement par fichier non épinglé');
    assert.match(warnings[0], /non épinglé/);
  } finally {
    removeTree(root);
  }
});

// Ce cas n'existe que sans @huggingface/transformers. Quand le moteur est installé (npm ci avec le lockfile),
// le test est ignoré : il ne peut pas vérifier l'erreur « moteur absent » sans désinstaller le paquet.
const transformersSpec = '@huggingface/transformers';
const engineInstalled = await import(transformersSpec).then(() => true, () => false);

test('ONNX local : sans moteur installé, erreur explicite engine-unavailable',
  { skip: engineInstalled ? 'moteur installé sur ce poste : le cas « sans moteur » ne se produit pas' : false },
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mar-onnx-'));
    try {
      const emb = new MAREmbeddingsOnnx({ modelDir: writeModel(root) });
      await assert.rejects(emb.describe(), isCode('engine-unavailable'));
    } finally {
      removeTree(root);
    }
  });

test('ONNX local : vecteur de mauvaise taille refusé', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mar-onnx-'));
  try {
    const loader: ExtractorLoader = async () => async (texts) => texts.map(() => [1, 0]);
    await assert.rejects(new MAREmbeddingsOnnx({ modelDir: writeModel(root), loader }).embed('x'), isCode('bad-response'));
  } finally {
    removeTree(root);
  }
});
