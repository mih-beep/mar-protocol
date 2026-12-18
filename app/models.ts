/**
 * Gestion des modèles quantifiés (GGUF) de l'application : téléversement vérifié, manifeste, enregistrement dans Ollama.
 * Zéro dépendance. Rien ici ne touche au noyau de MAR.
 */
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { IncomingMessage } from 'node:http';

export class ModelError extends Error {
  /** Code stable pour l'interface (traduit côté client) ; `message` reste le texte de repli. */
  constructor(public readonly status: number, message: string, public readonly code?: string, public readonly params?: Record<string, string | number>) {
    super(message);
    this.name = 'ModelError';
  }
}

export interface ManifestEntry {
  file: string;
  bytes: number;
  sha256: string;
  uploadedAt: string;
}

const FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.gguf$/;
const OLLAMA_NAME_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/;
const SHA_RE = /^[0-9a-f]{64}$/;

export class ModelLibrary {
  private readonly dir: string;
  private readonly manifestPath: string;

  constructor(dataDir: string, private readonly maxBytes: number) {
    this.dir = path.join(dataDir, 'models');
    this.manifestPath = path.join(this.dir, 'manifest.json');
  }

  async list(): Promise<ManifestEntry[]> {
    try {
      const raw = JSON.parse(await fsp.readFile(this.manifestPath, 'utf8')) as ManifestEntry[];
      return Array.isArray(raw) ? raw : [];
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw new ModelError(500, 'manifeste des modèles illisible', 'manifest-unreadable');
    }
  }

  private async writeManifest(entries: ManifestEntry[]): Promise<void> {
    const tmp = this.manifestPath + '.tmp';
    await fsp.writeFile(tmp, JSON.stringify(entries, null, 2));
    await fsp.rename(tmp, this.manifestPath);
  }

  /** Reçoit le fichier en flux : hash calculé au vol, taille bornée, signature GGUF vérifiée, rename atomique. */
  async upload(file: string, req: IncomingMessage, expectedSha256?: string): Promise<ManifestEntry> {
    if (!FILE_RE.test(file)) throw new ModelError(400, 'nom de fichier invalide (lettres, chiffres, . _ - ; extension .gguf)', 'file-name-invalid');
    if (expectedSha256 !== undefined && !SHA_RE.test(expectedSha256)) throw new ModelError(400, 'sha256 attendu invalide (64 caractères hexadécimaux)', 'sha-invalid');
    await fsp.mkdir(this.dir, { recursive: true });
    if ((await this.list()).some((e) => e.file === file)) throw new ModelError(409, `${file} existe déjà`, 'file-exists', { file });

    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > this.maxBytes) throw new ModelError(413, `fichier trop gros (limite ${this.maxBytes} octets)`, 'file-too-large');
    if (Number.isFinite(declared) && declared > 0) {
      const st = await fsp.statfs(this.dir);
      if (st.bavail * st.bsize < declared * 1.02) throw new ModelError(507, 'espace disque insuffisant', 'disk-space-short');
    }

    const finalPath = path.join(this.dir, file);
    const partPath = finalPath + '.part';
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    let head = Buffer.alloc(0);
    const maxBytes = this.maxBytes;
    const gate = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        bytes += chunk.length;
        if (bytes > maxBytes) return cb(new ModelError(413, 'fichier trop gros', 'file-too-large'));
        if (head.length < 4) {
          head = Buffer.concat([head, chunk.subarray(0, 4 - head.length)]);
          if (head.length >= 4 && head.toString('latin1') !== 'GGUF') return cb(new ModelError(400, "ce fichier n'est pas un GGUF (signature absente)", 'not-gguf'));
        }
        hash.update(chunk);
        cb(null, chunk);
      }
    });
    try {
      await pipeline(req, gate, fs.createWriteStream(partPath, { flags: 'wx' }));
    } catch (err) {
      await fsp.rm(partPath, { force: true });
      if (err instanceof ModelError) throw err;
      throw new ModelError(400, `téléversement interrompu (${(err as Error).message})`, 'upload-interrupted', { detail: (err as Error).message });
    }
    if (bytes < 4 || head.toString('latin1') !== 'GGUF') {
      await fsp.rm(partPath, { force: true });
      throw new ModelError(400, "ce fichier n'est pas un GGUF (signature absente)", 'not-gguf');
    }
    const sha256 = hash.digest('hex');
    if (expectedSha256 !== undefined && expectedSha256.toLowerCase() !== sha256) {
      await fsp.rm(partPath, { force: true });
      throw new ModelError(422, `empreinte différente de celle attendue (reçu ${sha256})`, 'sha-mismatch', { received: sha256 });
    }
    await fsp.rename(partPath, finalPath);
    const entry: ManifestEntry = { file, bytes, sha256, uploadedAt: new Date().toISOString() };
    await this.writeManifest([...(await this.list()), entry]);
    return entry;
  }

  /**
   * Enregistre un GGUF téléversé dans Ollama : envoi du blob (adressé par son SHA-256), puis création du modèle.
   * Le fichier est revérifié avant envoi : s'il a changé sur le disque depuis le téléversement, on refuse.
   */
  async register(file: string, modelName: string, ollamaUrl: string, doFetch: typeof fetch = fetch): Promise<void> {
    if (!OLLAMA_NAME_RE.test(modelName)) throw new ModelError(400, 'nom de modèle invalide (minuscules, chiffres, . _ : -)', 'model-name-invalid');
    const entry = (await this.list()).find((e) => e.file === file);
    if (!entry) throw new ModelError(404, `${file} n'est pas dans le manifeste`, 'not-in-manifest', { file });
    const full = path.join(this.dir, entry.file);
    const h = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(full)) h.update(chunk as Buffer);
    if (h.digest('hex') !== entry.sha256) throw new ModelError(409, `${file} a changé depuis son téléversement : empreinte différente`, 'file-changed', { file });

    const base = ollamaUrl.replace(/\/+$/, '');
    const digest = `sha256:${entry.sha256}`;
    try {
      const head = await doFetch(`${base}/api/blobs/${digest}`, { method: 'HEAD' });
      if (head.status === 404) {
        const push = await doFetch(`${base}/api/blobs/${digest}`, {
          method: 'POST',
          body: Readable.toWeb(fs.createReadStream(full)) as unknown as BodyInit,
          // @ts-expect-error `duplex` n'est pas encore dans les types DOM de Node
          duplex: 'half'
        });
        if (!push.ok) throw new ModelError(502, `Ollama a refusé le blob : HTTP ${push.status}`, 'ollama-blob-refused', { status: push.status });
      } else if (!head.ok) {
        throw new ModelError(502, `Ollama a répondu HTTP ${head.status} à la vérification du blob`, 'ollama-blob-check', { status: head.status });
      }
      const create = await doFetch(`${base}/api/create`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: modelName, files: { [entry.file]: digest }, stream: false })
      });
      if (!create.ok) {
        const detail = (await create.text().catch(() => '')).slice(0, 200);
        throw new ModelError(502, `Ollama a refusé la création : HTTP ${create.status} ${detail}`, 'ollama-create-refused', { status: create.status, detail });
      }
    } catch (err) {
      if (err instanceof ModelError) throw err;
      throw new ModelError(502, `Ollama injoignable sur ${base} (${(err as Error).message})`, 'ollama-unreachable-at', { base, detail: (err as Error).message });
    }
  }
}
