// Prépare le moteur Node embarqué dans www/nodejs/ : le plugin le lit à cet endroit (nodeDir « nodejs », relatif à webDir = www).
// Contenu : les fichiers de nodejs-project/, le SDK compilé (dist/) dans node_modules/mar-protocol/, et la dépendance d'exécution du SDK (diff) dans node_modules/diff/.
// Moteur sémantique local (optionnel) : la fermeture de @huggingface/transformers dans node_modules/, puis le modèle et son manifeste dans models/multilingual-e5-small/.
// Aucun appel à npm ici : les dépendances sont copiées depuis node_modules/ de la racine (installé par npm ci ou npm install).
// Prérequis : `npm run build` à la racine du dépôt (ce script le lance si dist/ manque).
// Variables : MAR_ONNX_MODEL_SRC (dossier du modèle), MAR_REQUIRE_MODEL=1 (échec au lieu d'avertissement, pour un build livré).
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as path from 'node:path';
import {
  TRANSFORMERS, buildModelManifest, collectClosure, copyModelFiles, copyPackage, dirSize, findPackageDir, resolveModelSource,
} from './prepare-node-onnx.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const app = path.resolve(here, '..'); const repo = path.resolve(app, '..');
if (!existsSync(path.join(repo, 'dist', 'index.js'))) execFileSync('npm', ['run', 'build'], { cwd: repo, stdio: 'inherit' });

const nodeSrc = path.join(app, 'nodejs-project');
const nodeRoot = path.join(app, 'www', 'nodejs');
rmSync(nodeRoot, { recursive: true, force: true });
mkdirSync(nodeRoot, { recursive: true });

// 1. Fichiers du moteur (sans les dossiers générés : le SDK est recopié ci-dessous).
const skip = new Set(['mar-protocol', 'node_modules']);
cpSync(nodeSrc, nodeRoot, { recursive: true, filter: (src) => !skip.has(path.basename(src)) });

// 2. Le SDK compilé, sous le nom « mar-protocol » que main.mjs importe.
const sdkDir = path.join(nodeRoot, 'node_modules', 'mar-protocol');
mkdirSync(sdkDir, { recursive: true });
cpSync(path.join(repo, 'dist'), path.join(sdkDir, 'dist'), { recursive: true });
const pkg = JSON.parse(readFileSync(path.join(repo, 'package.json'), 'utf8'));
writeFileSync(path.join(sdkDir, 'package.json'), JSON.stringify({ name: 'mar-protocol', version: pkg.version, type: 'module', main: 'dist/index.js', exports: { '.': './dist/index.js' } }, null, 2));

// 3. Dépendance d'exécution du SDK : mar-core.ts importe « diff ».
const diffDir = path.join(repo, 'node_modules', 'diff');
if (!existsSync(diffDir)) throw new Error('dépendance « diff » absente de node_modules à la racine : lancez « npm ci » à la racine du dépôt.');
cpSync(diffDir, path.join(nodeRoot, 'node_modules', 'diff'), { recursive: true });

// 4. Moteur ONNX local. Sans le paquet ni le modèle, l'APK reste utilisable (recherche par mots) : un avertissement suffit,
//    sauf si MAR_REQUIRE_MODEL=1 (build livré).
const requireModel = process.env.MAR_REQUIRE_MODEL === '1';
const missingModel = (why) => {
  if (requireModel) throw new Error(`${why} — MAR_REQUIRE_MODEL=1 : build interrompu.`);
  console.warn(`AVERTISSEMENT : ${why}. L'APK démarrera avec la recherche par mots (FTS5), sans recherche sémantique locale.`);
};

const transformersDir = findPackageDir(TRANSFORMERS, repo);
if (transformersDir === null) {
  missingModel(`${TRANSFORMERS} absent de node_modules à la racine (npm ci avec le lockfile)`);
} else {
  const closure = collectClosure(transformersDir);
  for (const [name, dir] of closure.packages) copyPackage(dir, path.join(nodeRoot, 'node_modules', name));
  console.log(`${closure.packages.size} paquets ONNX copiés dans node_modules/ (exclus : ${closure.excluded.join(', ') || 'aucun'})`);
  if (closure.missing.length > 0) console.warn(`Dépendances optionnelles absentes : ${closure.missing.join(', ')}`);
  if (!closure.packages.has('onnxruntime-web')) missingModel('onnxruntime-web absent de la fermeture de transformers (WASM introuvable)');
}

const modelSrc = resolveModelSource();
const modelDest = path.join(nodeRoot, 'models', 'multilingual-e5-small');
if (modelSrc === null) {
  missingModel('modèle multilingual-e5-small introuvable (MAR_ONNX_MODEL_SRC ou cache Hugging Face)');
} else {
  const copied = copyModelFiles(modelSrc, modelDest);
  if (copied.missing.length > 0) {
    missingModel(`fichiers du modèle absents dans ${modelSrc} : ${copied.missing.join(', ')}`);
  } else {
    const template = JSON.parse(readFileSync(path.join(app, 'model-manifest.json'), 'utf8'));
    const manifest = buildModelManifest(template, modelDest);
    console.log(`modèle ${manifest.model} copié (${manifest.files.length} fichiers, SHA-256 inscrits dans manifest.json)`);
  }
}

console.log(`SDK ${pkg.version} copié dans www/nodejs/ (${(dirSize(nodeRoot) / 1048576).toFixed(1)} Mo au total)`);
