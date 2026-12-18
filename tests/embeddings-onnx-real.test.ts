/**
 * Test RÉEL du moteur ONNX local : @huggingface/transformers et un modèle embarqué (multilingual-e5-small).
 *
 * Ignoré automatiquement tant que l'une des deux conditions manque :
 *   - le paquet @huggingface/transformers est installé (npm ci à la racine, avec le lockfile) ;
 *   - MAR_ONNX_MODEL_DIR désigne un dossier contenant manifest.json et les fichiers listés.
 *
 * Lancement sur votre machine :
 *   MAR_ONNX_MODEL_DIR=/chemin/vers/www/nodejs/models/multilingual-e5-small node --import tsx --test tests/embeddings-onnx-real.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { MAREmbeddingsOnnx, readManifest } from '../src/embeddings-onnx.js';
import { cosine } from '../src/embeddings.js';

const modelDir = process.env.MAR_ONNX_MODEL_DIR;
const transformersSpec = '@huggingface/transformers';
const transformersInstalled = await import(transformersSpec).then(() => true, () => false);

let skip: string | false = false;
if (!transformersInstalled) skip = '@huggingface/transformers non installé (npm ci avec le lockfile)';
else if (!modelDir) skip = 'MAR_ONNX_MODEL_DIR non défini';
else if (!fs.existsSync(path.join(modelDir, 'manifest.json'))) skip = `manifest.json absent dans ${modelDir}`;

test('ONNX réel : dimensions du manifeste, déterminisme, et le bon passage remonte', { skip, timeout: 600_000 }, async () => {
  const manifest = await readManifest(modelDir as string);
  const emb = new MAREmbeddingsOnnx({ modelDir: modelDir as string });
  const fp = await emb.describe();
  assert.equal(fp.dimensions, manifest.dimensions);
  assert.equal(fp.dimensions, 384, 'multilingual-e5-small produit 384 dimensions');

  const once = await emb.embed('bonjour', 'query');
  const twice = await emb.embed('bonjour', 'query');
  assert.equal(once.length, 384);
  assert.deepEqual(twice, once, 'même texte, même vecteur');

  const [budget, financement, cuisine] = await emb.embedBatch(
    ['budget annuel', 'financement annuel du club', 'recette de polenta au four'],
    'query',
  );
  assert.ok(cosine(budget, financement) > cosine(budget, cuisine), '« budget » est plus proche de « financement » que de « cuisine »');
});
