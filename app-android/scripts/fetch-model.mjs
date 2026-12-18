// Télécharge le modèle sémantique (Xenova/multilingual-e5-small, dtype q8) pour l'APK : les fichiers de MODEL_FILES, depuis
// Hugging Face, à un commit précis. Pas de passage par transformers : un téléchargement HTTP suffit, et le layout obtenu est
// celui que le moteur attend (<dossier>/onnx/model_quantized.onnx, config.json, tokenizer.json, tokenizer_config.json).
// Intégrité : quand l'API fournit l'empreinte LFS (SHA-256) et la taille d'un fichier, le fichier téléchargé doit y correspondre.
// Sans empreinte LFS, un avertissement est affiché et l'empreinte calculée est imprimée (à épingler dans model-manifest.json).
// Variables : MAR_MODEL_REVISION (branche ou commit, défaut « main »), MAR_HF_BASE (défaut https://huggingface.co ; tests).
// Usage : node app-android/scripts/fetch-model.mjs [dossier-cible]
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MODEL_FILES, sha256OfFile } from './prepare-node-onnx.mjs';

export const MODEL_REPO = 'Xenova/multilingual-e5-small';
export const DEFAULT_BASE = 'https://huggingface.co';

/** Commit exact d'une révision et empreintes LFS (sha256, taille) des fichiers, quand l'API les donne. */
export async function fetchRevisionInfo({ base = DEFAULT_BASE, revision = 'main', fetchImpl = fetch } = {}) {
  const url = `${base}/api/models/${MODEL_REPO}/revision/${encodeURIComponent(revision)}?blobs=true`;
  const res = await fetchImpl(url, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`API Hugging Face : HTTP ${res.status} pour ${url}`);
  const data = await res.json();
  if (typeof data.sha !== 'string' || !/^[0-9a-f]{40}$/.test(data.sha)) {
    throw new Error('API Hugging Face : commit (sha) absent de la réponse.');
  }
  const lfs = new Map();
  for (const sibling of Array.isArray(data.siblings) ? data.siblings : []) {
    if (sibling?.rfilename && typeof sibling.lfs?.sha256 === 'string') {
      lfs.set(sibling.rfilename, { sha256: sibling.lfs.sha256, size: sibling.lfs.size ?? null });
    }
  }
  return { commit: data.sha, lfs };
}

export function resolveFileUrl(base, commit, file) {
  return `${base}/${MODEL_REPO}/resolve/${commit}/${file}`;
}

/** Télécharge `url` vers `dest.part` en calculant le SHA-256 au passage. Renvoie l'empreinte et la taille ; le .part reste à renommer. */
async function downloadToPart(url, dest, fetchImpl) {
  const part = `${dest}.part`;
  mkdirSync(path.dirname(dest), { recursive: true });
  const res = await fetchImpl(url);
  if (!res.ok || !res.body) throw new Error(`téléchargement de ${url} : HTTP ${res.status}`);
  const hash = createHash('sha256');
  let size = 0;
  const counter = new Transform({
    transform(chunk, _encoding, callback) {
      hash.update(chunk);
      size += chunk.length;
      callback(null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(res.body), counter, createWriteStream(part));
  } catch (err) {
    rmSync(part, { force: true });
    throw err;
  }
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > 0 && declared !== size) {
    rmSync(part, { force: true });
    throw new Error(`${url} : ${size} octets reçus, ${declared} annoncés : téléchargement incomplet.`);
  }
  return { sha256: hash.digest('hex'), size, part };
}

/**
 * Télécharge les fichiers du modèle dans `targetDir`. Un fichier déjà présent dont l'empreinte LFS correspond n'est pas
 * retéléchargé (utile avec un cache de CI). En cas d'empreinte qui ne correspond pas, rien n'est écrit à la destination.
 */
export async function fetchModel({
  targetDir,
  base = DEFAULT_BASE,
  revision = 'main',
  fetchImpl = fetch,
  log = console.log,
  warn = console.warn,
} = {}) {
  const info = await fetchRevisionInfo({ base, revision, fetchImpl });
  log(`Modèle ${MODEL_REPO} : commit ${info.commit} (révision « ${revision} »)`);
  mkdirSync(targetDir, { recursive: true });
  const files = [];
  for (const file of MODEL_FILES) {
    const dest = path.join(targetDir, file);
    const entry = info.lfs.get(file) ?? null;
    if (entry === null) warn(`AVERTISSEMENT : pas d'empreinte LFS pour ${file} : intégrité non vérifiée par l'API.`);
    if (entry !== null && existsSync(dest) && sha256OfFile(dest) === entry.sha256) {
      log(`${file} : déjà présent avec la bonne empreinte, téléchargement évité.`);
      files.push({ file, sha256: entry.sha256, size: statSync(dest).size, reused: true });
      continue;
    }
    const { sha256, size, part } = await downloadToPart(resolveFileUrl(base, info.commit, file), dest, fetchImpl);
    if (entry !== null && sha256 !== entry.sha256) {
      rmSync(part, { force: true });
      throw new Error(`${file} : SHA-256 ${sha256} ≠ empreinte LFS ${entry.sha256} : téléchargement corrompu ou modèle inattendu.`);
    }
    if (entry !== null && entry.size !== null && size !== entry.size) {
      rmSync(part, { force: true });
      throw new Error(`${file} : ${size} octets, ${entry.size} attendus (empreinte LFS).`);
    }
    renameSync(part, dest);
    files.push({ file, sha256, size, reused: false });
  }
  return { commit: info.commit, files };
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const target = process.argv[2] ?? path.join(here, '..', '.mar-models', 'multilingual-e5-small');
  const revision = process.env.MAR_MODEL_REVISION || 'main';
  const base = process.env.MAR_HF_BASE || DEFAULT_BASE;
  fetchModel({ targetDir: path.resolve(target), base, revision })
    .then(({ files }) => {
      let total = 0;
      for (const f of files) {
        total += f.size;
        console.log(`  ${f.file}  ${(f.size / 1048576).toFixed(1)} Mo  sha256=${f.sha256}${f.reused ? '  (réutilisé)' : ''}`);
      }
      console.log(`Total : ${(total / 1048576).toFixed(1)} Mo dans ${path.resolve(target)}`);
    })
    .catch((err) => {
      console.error(`ERREUR : ${err.message}`);
      process.exitCode = 1;
    });
}
