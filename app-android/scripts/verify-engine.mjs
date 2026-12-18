// Vérifie le moteur ONNX copié dans www/nodejs/ (appelé par la CI après prepare:node, avant la compilation Gradle).
// 1. models/multilingual-e5-small/manifest.json existe, liste onnx/model_quantized.onnx, et chaque fichier listé existe
//    avec le SHA-256 du manifeste.
// 2. import('@huggingface/transformers') se résout depuis www/nodejs/ : toutes les dépendances copiées sont là.
// 3. Diagnostic (avertissement seulement) : fichiers de transformers qui importent onnxruntime-node de façon statique, et
//    taille des paquets de node_modules. Le binaire natif onnxruntime-node n'existe pas sur Android : si l'import est statique,
//    le moteur ne peut pas se charger sur l'appareil. La CI ne le prouve pas ; elle le signale.
// Usage : node scripts/verify-engine.mjs [dossier www/nodejs]   (code 1 si 1 ou 2 échoue)
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MODEL_SUBDIR = path.join('models', 'multilingual-e5-small');
export const REQUIRED_MODEL_FILE = 'onnx/model_quantized.onnx';
const NATIVE_IMPORT = /import\s+(?:[^'"`;]*?\s+from\s+)?['"]onnxruntime-node['"]/;

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

/** Contrôle le dossier du modèle par rapport à son manifeste. */
export function checkModelDir(modelDir) {
  const manifestPath = path.join(modelDir, 'manifest.json');
  if (!existsSync(manifestPath)) return { ok: false, errors: [`manifest.json absent dans ${modelDir}`], files: [] };
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const errors = [];
  const files = [];
  const listed = Array.isArray(manifest.files) ? manifest.files : [];
  if (!listed.some((f) => f.path === REQUIRED_MODEL_FILE)) errors.push(`le manifeste ne liste pas ${REQUIRED_MODEL_FILE}`);
  for (const entry of listed) {
    const file = path.join(modelDir, entry.path);
    if (!existsSync(file)) {
      errors.push(`${entry.path} absent`);
      continue;
    }
    if (sha256(file) !== entry.sha256) errors.push(`${entry.path} : SHA-256 différent de celui du manifeste`);
    files.push({ path: entry.path, size: statSync(file).size });
  }
  return { ok: errors.length === 0, errors, files, model: manifest.model ?? null, dtype: manifest.dtype ?? null };
}

/** Vérifie que le paquet @huggingface/transformers se charge depuis nodeRoot (même résolution que le moteur embarqué). */
export function checkTransformersImport(nodeRoot) {
  const code = "await import('@huggingface/transformers'); console.log('import-ok');";
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: nodeRoot, encoding: 'utf8' });
  const ok = run.status === 0 && run.stdout.includes('import-ok');
  return { ok, output: `${run.stderr || run.stdout || ''}`.trim().slice(0, 800) };
}

/** Fichiers d'un paquet qui importent onnxruntime-node statiquement (chemins relatifs au dossier donné). */
export function findStaticNativeImports(pkgDir) {
  const hits = [];
  if (!existsSync(pkgDir)) return hits;
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(m?js|cjs)$/.test(entry.name) && NATIVE_IMPORT.test(readFileSync(full, 'utf8'))) {
        hits.push(path.relative(pkgDir, full));
      }
    }
  };
  walk(pkgDir);
  return hits;
}

/** Taille (octets) de chaque paquet de node_modules, du plus lourd au plus léger. */
export function listPackageSizes(nodeModulesDir) {
  if (!existsSync(nodeModulesDir)) return [];
  const sizeOf = (dir) => {
    let total = 0;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      total += entry.isDirectory() ? sizeOf(full) : statSync(full).size;
    }
    return total;
  };
  const sizes = [];
  for (const entry of readdirSync(nodeModulesDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(nodeModulesDir, entry.name);
    if (entry.name.startsWith('@') && entry.isDirectory()) {
      for (const scoped of readdirSync(full, { withFileTypes: true })) {
        const scopedDir = path.join(full, scoped.name);
        sizes.push({ name: `${entry.name}/${scoped.name}`, bytes: sizeOf(scopedDir) });
      }
    } else {
      sizes.push({ name: entry.name, bytes: sizeOf(full) });
    }
  }
  return sizes.sort((a, b) => b.bytes - a.bytes);
}

/** Rapport complet pour un dossier www/nodejs. `importCheck: false` saute la résolution (utile aux tests). */
export function verifyEngine(nodeRoot, { importCheck = true } = {}) {
  const model = checkModelDir(path.join(nodeRoot, MODEL_SUBDIR));
  const importResult = importCheck ? checkTransformersImport(nodeRoot) : null;
  const nodeModules = path.join(nodeRoot, 'node_modules');
  return {
    ok: model.ok && (importResult === null || importResult.ok),
    model,
    importResult,
    staticNativeImports: findStaticNativeImports(path.join(nodeModules, '@huggingface', 'transformers', 'dist')),
    largestPackages: listPackageSizes(nodeModules).slice(0, 10),
  };
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const nodeRoot = path.resolve(process.argv[2] ?? path.join(here, '..', 'www', 'nodejs'));
  const report = verifyEngine(nodeRoot);
  const mb = (bytes) => `${(bytes / 1048576).toFixed(1)} Mo`;
  console.log(`Modèle : ${report.model.ok ? 'OK' : 'ERREUR'} (${report.model.model ?? '?'}, dtype ${report.model.dtype ?? '?'})`);
  for (const f of report.model.files) console.log(`  ${f.path}  ${mb(f.size)}`);
  for (const e of report.model.errors) console.log(`  ERREUR : ${e}`);
  if (report.importResult) {
    console.log(`Résolution de @huggingface/transformers : ${report.importResult.ok ? 'OK' : 'ERREUR'}`);
    if (!report.importResult.ok) console.log(report.importResult.output);
  }
  if (report.staticNativeImports.length > 0) {
    console.log(`AVERTISSEMENT : import statique de onnxruntime-node dans ${report.staticNativeImports.join(', ')}.`);
    console.log('  Ce binaire natif n’existe pas sur Android : vérifier le chargement sur appareil avant de publier.');
  } else {
    console.log('Aucun import statique de onnxruntime-node dans transformers/dist.');
  }
  console.log('Plus gros paquets de www/nodejs/node_modules :');
  for (const p of report.largestPackages) console.log(`  ${mb(p.bytes).padStart(9)}  ${p.name}`);
  process.exitCode = report.ok ? 0 : 1;
}
