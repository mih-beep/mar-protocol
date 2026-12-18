/**
 * Téléchargement du modèle pour l'APK (app-android/scripts/fetch-model.mjs) contre un faux Hugging Face local :
 * commit résolu, empreintes LFS, fichier corrompu, fichier absent, API en panne, fichiers déjà présents.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { MODEL_FILES } from '../app-android/scripts/prepare-node-onnx.mjs';
import { fetchModel, MODEL_REPO } from '../app-android/scripts/fetch-model.mjs';

const COMMIT = '0123456789abcdef0123456789abcdef01234567';
const sha = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mar-fetch-'));
const quiet = { log: () => {}, warn: () => {} };

/** Contenu d'origine, par fichier : c'est lui que l'API annonce (empreintes LFS). */
const contents = new Map<string, Buffer>(
  MODEL_FILES.map((f) => [f, f.endsWith('.onnx') ? Buffer.alloc(200_000, 1) : Buffer.from(`contenu de ${f}\n`)]),
);

const state = {
  apiStatus: 200,
  withLfs: true,
  served: new Map<string, Buffer>(),
  missing: new Set<string>(),
  hits: { api: 0, resolve: 0 },
};

function reset(): void {
  state.apiStatus = 200;
  state.withLfs = true;
  state.served = new Map(contents);
  state.missing = new Set();
  state.hits = { api: 0, resolve: 0 };
}

let server: http.Server;
let base = '';

before(async () => {
  server = http.createServer((req, res) => {
    const url = req.url ?? '';
    if (url.startsWith(`/api/models/${MODEL_REPO}/revision/main`)) {
      state.hits.api++;
      if (state.apiStatus !== 200) {
        res.writeHead(state.apiStatus).end('erreur');
        return;
      }
      const siblings = MODEL_FILES.map((f) => {
        const original = contents.get(f) as Buffer;
        return state.withLfs
          ? { rfilename: f, size: original.length, lfs: { sha256: sha(original), size: original.length } }
          : { rfilename: f };
      });
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ sha: COMMIT, siblings }));
      return;
    }
    const prefix = `/${MODEL_REPO}/resolve/${COMMIT}/`;
    if (url.startsWith(prefix)) {
      state.hits.resolve++;
      const file = url.slice(prefix.length);
      const body = state.served.get(file);
      if (state.missing.has(file) || body === undefined) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'content-length': String(body.length) }).end(body);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(() => new Promise<void>((resolve) => server.close(() => resolve())));

test('télécharge les fichiers au commit résolu, avec les empreintes LFS', async () => {
  reset();
  const target = tmp();
  const result = await fetchModel({ targetDir: target, base, ...quiet });
  assert.equal(result.commit, COMMIT);
  assert.equal(result.files.length, MODEL_FILES.length);
  for (const f of MODEL_FILES) {
    assert.deepEqual(fs.readFileSync(path.join(target, f)), contents.get(f));
  }
  assert.equal(state.hits.api, 1);
  assert.equal(state.hits.resolve, MODEL_FILES.length);
});

test('refuse un fichier dont le SHA-256 ne correspond pas à l’empreinte LFS, sans rien écrire à la destination', async () => {
  reset();
  state.served.set('onnx/model_quantized.onnx', Buffer.alloc(200_000, 2));
  const target = tmp();
  await assert.rejects(fetchModel({ targetDir: target, base, ...quiet }), /SHA-256 .* ≠ empreinte LFS/);
  assert.equal(fs.existsSync(path.join(target, 'onnx', 'model_quantized.onnx')), false);
  assert.equal(fs.existsSync(path.join(target, 'onnx', 'model_quantized.onnx.part')), false);
});

test('signale un fichier absent du dépôt (HTTP 404)', async () => {
  reset();
  state.missing.add('tokenizer.json');
  await assert.rejects(fetchModel({ targetDir: tmp(), base, ...quiet }), /HTTP 404/);
});

test('échoue si l’API de révision ne répond pas', async () => {
  reset();
  state.apiStatus = 500;
  await assert.rejects(fetchModel({ targetDir: tmp(), base, ...quiet }), /API Hugging Face : HTTP 500/);
});

test('sans empreinte LFS : un avertissement par fichier, téléchargement tout de même, empreinte calculée', async () => {
  reset();
  state.withLfs = false;
  const warnings: string[] = [];
  const result = await fetchModel({ targetDir: tmp(), base, log: () => {}, warn: (m) => warnings.push(m) });
  assert.equal(warnings.length, MODEL_FILES.length);
  const onnx = result.files.find((f) => f.file === 'onnx/model_quantized.onnx');
  assert.equal(onnx?.sha256, sha(contents.get('onnx/model_quantized.onnx') as Buffer));
});

test('ne retélécharge pas un fichier déjà présent avec la bonne empreinte', async () => {
  reset();
  const target = tmp();
  await fetchModel({ targetDir: target, base, ...quiet });
  const resolvedBefore = state.hits.resolve;
  const second = await fetchModel({ targetDir: target, base, ...quiet });
  assert.equal(state.hits.resolve, resolvedBefore, 'aucun fichier relu depuis le réseau');
  assert.ok(second.files.every((f) => f.reused));
});
