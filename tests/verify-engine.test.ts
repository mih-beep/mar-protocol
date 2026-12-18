/**
 * Vérification du moteur copié (app-android/scripts/verify-engine.mjs) sur de faux dossiers : manifeste et SHA-256,
 * résolution de @huggingface/transformers depuis le dossier, imports statiques de onnxruntime-node, tailles des paquets.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import {
  MODEL_SUBDIR, checkModelDir, checkTransformersImport, findStaticNativeImports, listPackageSizes, verifyEngine,
} from '../app-android/scripts/verify-engine.mjs';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mar-verify-'));
const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

const FILES: Record<string, string> = {
  'config.json': '{}',
  'tokenizer.json': '{"v":1}',
  'tokenizer_config.json': '{}',
  'onnx/model_quantized.onnx': 'poids',
};

/** Faux www/nodejs : modèle avec un manifeste exact, et un faux @huggingface/transformers résoluble depuis ce dossier. */
function fakeNodeRoot(root: string, transformersBody = 'export const ok = true;\n'): string {
  const modelDir = path.join(root, MODEL_SUBDIR);
  for (const [p, text] of Object.entries(FILES)) write(path.join(modelDir, p), text);
  const manifest = {
    model: 'multilingual-e5-small',
    source: 'Xenova/multilingual-e5-small',
    dtype: 'q8',
    dimensions: 384,
    files: Object.entries(FILES).map(([p, text]) => ({ path: p, sha256: sha(text) })),
  };
  write(path.join(modelDir, 'manifest.json'), JSON.stringify(manifest));
  const pkg = path.join(root, 'node_modules', '@huggingface', 'transformers');
  write(path.join(pkg, 'package.json'), JSON.stringify({ name: '@huggingface/transformers', type: 'module', exports: { '.': './dist/index.js' } }));
  write(path.join(pkg, 'dist', 'index.js'), transformersBody);
  return root;
}

test('modèle : manifeste exact → OK, avec la taille de chaque fichier', () => {
  const root = fakeNodeRoot(tmp());
  const check = checkModelDir(path.join(root, MODEL_SUBDIR));
  assert.equal(check.ok, true, check.errors.join(' ; '));
  assert.equal(check.files.length, Object.keys(FILES).length);
  assert.equal(check.dtype, 'q8');
});

test('modèle : un fichier modifié après le manifeste → erreur de SHA-256', () => {
  const root = fakeNodeRoot(tmp());
  fs.writeFileSync(path.join(root, MODEL_SUBDIR, 'onnx', 'model_quantized.onnx'), 'autre chose');
  const check = checkModelDir(path.join(root, MODEL_SUBDIR));
  assert.equal(check.ok, false);
  assert.match(check.errors.join(' '), /SHA-256 différent/);
});

test('modèle : fichier listé mais absent → erreur', () => {
  const root = fakeNodeRoot(tmp());
  fs.rmSync(path.join(root, MODEL_SUBDIR, 'tokenizer.json'));
  const check = checkModelDir(path.join(root, MODEL_SUBDIR));
  assert.equal(check.ok, false);
  assert.match(check.errors.join(' '), /tokenizer\.json absent/);
});

test('modèle : manifest.json absent → erreur', () => {
  const root = fakeNodeRoot(tmp());
  fs.rmSync(path.join(root, MODEL_SUBDIR, 'manifest.json'));
  const check = checkModelDir(path.join(root, MODEL_SUBDIR));
  assert.equal(check.ok, false);
  assert.match(check.errors[0], /manifest\.json absent/);
});

test('modèle : manifeste qui ne liste pas les poids quantifiés → erreur', () => {
  const root = fakeNodeRoot(tmp());
  const manifestPath = path.join(root, MODEL_SUBDIR, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.files = manifest.files.filter((f: { path: string }) => f.path !== 'onnx/model_quantized.onnx');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  const check = checkModelDir(path.join(root, MODEL_SUBDIR));
  assert.equal(check.ok, false);
  assert.match(check.errors.join(' '), /onnx\/model_quantized\.onnx/);
});

test('transformers : se résout depuis le dossier copié', () => {
  const root = fakeNodeRoot(tmp());
  const result = checkTransformersImport(root);
  assert.equal(result.ok, true, result.output);
});

test('transformers : une dépendance copiée manquante fait échouer la résolution', () => {
  const root = fakeNodeRoot(tmp(), "import 'paquet-absent-du-bundle';\nexport const ok = true;\n");
  const result = checkTransformersImport(root);
  assert.equal(result.ok, false);
  assert.match(result.output, /paquet-absent-du-bundle/);
});

test('onnxruntime-node : détecte l’import statique, ignore l’import dynamique et les autres paquets', () => {
  const dir = path.join(tmp(), 'dist');
  write(path.join(dir, 'node.mjs'), "import * as ort from 'onnxruntime-node';\nexport { ort };\n");
  write(path.join(dir, 'lazy.mjs'), "export const load = () => import('onnxruntime-node');\n");
  write(path.join(dir, 'web.mjs'), 'import * as ort from "onnxruntime-web";\n');
  assert.deepEqual(findStaticNativeImports(dir), ['node.mjs']);
});

test('tailles : paquets triés du plus lourd au plus léger, scopes inclus', () => {
  const nm = path.join(tmp(), 'node_modules');
  write(path.join(nm, 'a', 'index.js'), 'x'.repeat(1000));
  write(path.join(nm, '@s', 'b', 'index.js'), 'x'.repeat(5000));
  write(path.join(nm, 'c', 'index.js'), 'x'.repeat(10));
  assert.deepEqual(listPackageSizes(nm).map((p) => p.name), ['@s/b', 'a', 'c']);
});

test('verifyEngine : dossier complet → OK ; sans saut de résolution, un modèle altéré reste une erreur', () => {
  const root = fakeNodeRoot(tmp());
  assert.equal(verifyEngine(root, { importCheck: false }).ok, true);
  fs.writeFileSync(path.join(root, MODEL_SUBDIR, 'config.json'), 'modifié');
  assert.equal(verifyEngine(root, { importCheck: false }).ok, false);
});
