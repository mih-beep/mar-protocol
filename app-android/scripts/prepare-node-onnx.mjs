// Bibliothèque de préparation du moteur ONNX local pour www/nodejs/ (appelée par prepare-node.mjs).
// Trois choses : la fermeture de dépendances de @huggingface/transformers (copiée à plat dans node_modules/), les fichiers
// du modèle (copiés depuis une source locale), et le manifeste du modèle avec les SHA-256 calculés sur les fichiers copiés.
// Aucun appel réseau, aucun appel à npm.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';

/** Paquets exclus de la copie : non utilisés pour l'extraction de caractéristiques de texte, et natifs (inutilisables sur Android). */
export const EXCLUDED_PACKAGES = new Set(['sharp']);

/** Fichiers du modèle nécessaires au chargement local (chemins relatifs au dossier du modèle). */
export const MODEL_FILES = ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'onnx/model_quantized.onnx'];

export const TRANSFORMERS = '@huggingface/transformers';

/** Trouve le dossier d'un paquet en remontant les node_modules à partir de `fromDir` (sans passer par les exports). */
export function findPackageDir(name, fromDir) {
  let dir = path.resolve(fromDir);
  for (;;) {
    const candidate = path.join(dir, 'node_modules', name);
    if (existsSync(path.join(candidate, 'package.json'))) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Fermeture des dépendances (dependencies + optionalDependencies) à partir de `rootDir`.
 * Renvoie les dossiers trouvés, par nom de paquet, et les noms introuvables (une dépendance optionnelle peut manquer).
 * Hypothèse : copie à plat ; si deux versions d'un même paquet coexistent, la première trouvée est gardée.
 */
export function collectClosure(rootDir, { exclude = EXCLUDED_PACKAGES } = {}) {
  const packages = new Map();
  const missing = new Set();
  const excluded = new Set();
  const rootPkg = JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const visit = (pkgDir) => {
    const pkg = JSON.parse(readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
    for (const dep of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) {
      if (packages.has(dep) || missing.has(dep) || excluded.has(dep)) continue;
      if (exclude.has(dep)) { excluded.add(dep); continue; }
      const dir = findPackageDir(dep, pkgDir);
      if (dir === null) { missing.add(dep); continue; }
      packages.set(dep, dir);
      visit(dir);
    }
  };
  packages.set(rootPkg.name, rootDir);
  visit(rootDir);
  return { packages, missing: [...missing], excluded: [...excluded] };
}

/** Copie un paquet entier (les liens symboliques sont suivis). */
export function copyPackage(srcDir, destDir) {
  mkdirSync(destDir, { recursive: true });
  cpSync(srcDir, destDir, { recursive: true, dereference: true });
}

/** Taille d'un dossier, en octets (parcours récursif). */
export function dirSize(dir) {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    total += entry.isDirectory() ? dirSize(full) : statSync(full).size;
  }
  return total;
}

/**
 * Dossier source du modèle : MAR_ONNX_MODEL_SRC si défini, sinon le cache Hugging Face de Xenova/multilingual-e5-small
 * (premier instantané qui contient les fichiers). Renvoie null si rien n'est trouvé.
 */
export function resolveModelSource(env = process.env, home = os.homedir()) {
  if (env.MAR_ONNX_MODEL_SRC) return env.MAR_ONNX_MODEL_SRC;
  const snapshots = path.join(home, '.cache', 'huggingface', 'hub', 'models--Xenova--multilingual-e5-small', 'snapshots');
  if (!existsSync(snapshots)) return null;
  for (const id of readdirSync(snapshots)) {
    const dir = path.join(snapshots, id);
    if (MODEL_FILES.every((f) => existsSync(path.join(dir, f)))) return dir;
  }
  return null;
}

/** Copie les fichiers du modèle. Renvoie la liste des fichiers manquants dans la source (rien n'est copié si elle est incomplète). */
export function copyModelFiles(srcDir, destDir) {
  const missing = MODEL_FILES.filter((f) => !existsSync(path.join(srcDir, f)));
  if (missing.length > 0) return { missing };
  for (const f of MODEL_FILES) {
    const dest = path.join(destDir, f);
    mkdirSync(path.dirname(dest), { recursive: true });
    cpSync(path.join(srcDir, f), dest, { dereference: true });
  }
  return { missing: [] };
}

export function sha256OfFile(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/**
 * Écrit le manifeste du modèle (manifest.json) à partir du gabarit (app-android/model-manifest.json).
 * Un SHA-256 déjà épinglé dans le gabarit doit correspondre au fichier copié, sinon le build échoue : le modèle n'est pas celui attendu.
 */
export function buildModelManifest(template, modelDir) {
  const files = template.files.map((f) => {
    const actual = sha256OfFile(path.join(modelDir, f.path));
    if (f.sha256 !== null && f.sha256 !== actual) {
      throw new Error(`SHA-256 de ${f.path} différent de l'empreinte épinglée dans model-manifest.json : modèle inattendu.`);
    }
    return { path: f.path, sha256: actual };
  });
  const manifest = {
    model: template.model,
    source: template.source,
    dtype: template.dtype,
    dimensions: template.dimensions,
    ...(template.prefixes ? { prefixes: template.prefixes } : {}),
    files,
  };
  writeFileSync(path.join(modelDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return manifest;
}
