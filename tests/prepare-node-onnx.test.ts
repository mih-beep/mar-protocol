/**
 * Préparation du moteur ONNX local pour l'APK (app-android/scripts/prepare-node-onnx.mjs), sur un faux arbre de paquets :
 * fermeture de dépendances, exclusions, dépendances optionnelles absentes, copie du modèle, manifeste et SHA-256 épinglés.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import {
  MODEL_FILES, buildModelManifest, collectClosure, copyModelFiles, findPackageDir, resolveModelSource,
} from '../app-android/scripts/prepare-node-onnx.mjs';
import { removeTree } from '../src/portable.js';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mar-prep-'));
const writePkg = (dir: string, json: Record<string, unknown>) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(json));
};

/** Faux arbre : transformers dépend de jinja, de onnxruntime-web, de sharp (exclu) et d'un optionnel absent. */
function fakeTree(root: string): string {
  const nm = path.join(root, 'node_modules');
  const transformers = path.join(nm, '@huggingface', 'transformers');
  writePkg(transformers, {
    name: '@huggingface/transformers',
    dependencies: { '@huggingface/jinja': '1', 'onnxruntime-web': '1' },
    optionalDependencies: { sharp: '1', 'paquet-absent': '1' },
  });
  writePkg(path.join(nm, '@huggingface', 'jinja'), { name: '@huggingface/jinja' });
  writePkg(path.join(nm, 'onnxruntime-web'), { name: 'onnxruntime-web' });
  writePkg(path.join(nm, 'sharp'), { name: 'sharp' });
  return transformers;
}

test('fermeture : dépendances trouvées, exclusions et optionnels absents signalés', () => {
  const root = tmp();
  try {
    const transformersDir = fakeTree(root);
    const closure = collectClosure(transformersDir);
    assert.deepEqual([...closure.packages.keys()].sort(), ['@huggingface/jinja', '@huggingface/transformers', 'onnxruntime-web']);
    assert.deepEqual(closure.excluded, ['sharp'], 'sharp est natif et inutile ici : exclu');
    assert.deepEqual(closure.missing, ['paquet-absent'], 'une dépendance optionnelle absente ne bloque pas');
  } finally {
    removeTree(root);
  }
});

test('recherche de paquet : remonte les node_modules à partir d’un dossier profond', () => {
  const root = tmp();
  try {
    fakeTree(root);
    const deep = path.join(root, 'node_modules', '@huggingface', 'transformers', 'dist', 'backends');
    fs.mkdirSync(deep, { recursive: true });
    assert.equal(findPackageDir('onnxruntime-web', deep), path.join(root, 'node_modules', 'onnxruntime-web'));
    assert.equal(findPackageDir('absent-partout', deep), null);
  } finally {
    removeTree(root);
  }
});

test('modèle : copie complète, ou rien du tout si un fichier manque', () => {
  const root = tmp();
  try {
    const src = path.join(root, 'src');
    for (const f of MODEL_FILES) {
      fs.mkdirSync(path.dirname(path.join(src, f)), { recursive: true });
      fs.writeFileSync(path.join(src, f), `contenu de ${f}`);
    }
    const dest = path.join(root, 'dest');
    assert.deepEqual(copyModelFiles(src, dest), { missing: [] });
    for (const f of MODEL_FILES) assert.ok(fs.existsSync(path.join(dest, f)), `copié : ${f}`);

    fs.rmSync(path.join(src, 'tokenizer.json'));
    const dest2 = path.join(root, 'dest2');
    assert.deepEqual(copyModelFiles(src, dest2).missing, ['tokenizer.json']);
    assert.equal(fs.existsSync(dest2), false, 'source incomplète : rien n’est copié');
  } finally {
    removeTree(root);
  }
});

test('manifeste : SHA-256 calculés ; un SHA épinglé qui ne correspond pas fait échouer le build', () => {
  const root = tmp();
  try {
    for (const f of MODEL_FILES) {
      fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      fs.writeFileSync(path.join(root, f), `contenu de ${f}`);
    }
    const template = {
      model: 'multilingual-e5-small', source: 'Xenova/multilingual-e5-small', dtype: 'q8', dimensions: 384,
      prefixes: { query: 'query: ', passage: 'passage: ' },
      files: MODEL_FILES.map((p) => ({ path: p, sha256: null as string | null })),
    };
    const manifest = buildModelManifest(template, root);
    assert.equal(manifest.files[0].sha256, sha(`contenu de ${MODEL_FILES[0]}`));
    assert.ok(fs.existsSync(path.join(root, 'manifest.json')));

    const pinned = { ...template, files: [{ path: MODEL_FILES[0], sha256: sha('autre contenu') }] };
    assert.throws(() => buildModelManifest(pinned, root), /modèle inattendu/);
    const good = { ...template, files: [{ path: MODEL_FILES[0], sha256: sha(`contenu de ${MODEL_FILES[0]}`) }] };
    assert.doesNotThrow(() => buildModelManifest(good, root));
  } finally {
    removeTree(root);
  }
});

test('source du modèle : variable d’environnement, puis cache Hugging Face, sinon rien', () => {
  const home = tmp();
  try {
    assert.equal(resolveModelSource({ MAR_ONNX_MODEL_SRC: '/ailleurs' }, home), '/ailleurs');
    assert.equal(resolveModelSource({}, home), null, 'pas de cache : rien trouvé');
    const snap = path.join(home, '.cache', 'huggingface', 'hub', 'models--Xenova--multilingual-e5-small', 'snapshots', 'abc');
    for (const f of MODEL_FILES) {
      fs.mkdirSync(path.dirname(path.join(snap, f)), { recursive: true });
      fs.writeFileSync(path.join(snap, f), 'x');
    }
    assert.equal(resolveModelSource({}, home), snap);
  } finally {
    removeTree(home);
  }
});
