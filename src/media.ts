/**
 * Médias d'une mémoire MAR : images, audio... Le store MAR garde du TEXTE ; un message peut seulement RÉFÉRENCER un média par
 * son empreinte SHA-256 (champ `media` du message scellé, donc couvert par la preuve du checkpoint). Le fichier lui-même vit
 * à part, dans un dossier adressé par contenu (`MARMediaStore`), et voyage dans le `.mar` si l'utilisateur le décide.
 *
 *   const ref = media.put(readFileSync('chat.png'), { mime: 'image/png', name: 'chat.png' });
 *   agent.addMessage(tab, marMediaMessage('user', 'Voici mon chat', [ref]));
 *
 * Aucun adaptateur n'attache encore de média tout seul (le proxy transmet les images au modèle mais ne les mémorise pas).
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { byCodepoint } from './portable.js';


export interface MARMediaRef { sha256: string; bytes: number; mime?: string; name?: string }

const HASH = /^[0-9a-f]{64}$/;
export const sha256Hex = (data: Uint8Array): string => crypto.createHash('sha256').update(data).digest('hex');

/** Message scellé (`{role, content, media}`) : à passer à `agent.addMessage`. Le format reste lisible par tous les adaptateurs. */
export function marMediaMessage(role: 'user' | 'assistant', content: string, media: readonly MARMediaRef[]): string {
  return JSON.stringify({ role, content, media: media.map((m) => ({ sha256: m.sha256, bytes: m.bytes, ...(m.mime ? { mime: m.mime } : {}), ...(m.name ? { name: m.name } : {}) })) });
}

/** Références de médias d'un message scellé (tableau vide si le message n'en a pas ou est mal formé). */
export function marMediaRefs(sealed: string): MARMediaRef[] {
  if (!sealed.includes('"media"')) return [];
  try {
    const v = JSON.parse(sealed) as { media?: unknown };
    if (!Array.isArray(v.media)) return [];
    const out: MARMediaRef[] = [];
    for (const m of v.media as Partial<MARMediaRef>[]) {
      if (typeof m?.sha256 === 'string' && HASH.test(m.sha256) && Number.isSafeInteger(m.bytes) && (m.bytes as number) >= 0) {
        out.push({ sha256: m.sha256, bytes: m.bytes as number, ...(typeof m.mime === 'string' ? { mime: m.mime.slice(0, 100) } : {}), ...(typeof m.name === 'string' ? { name: m.name.slice(0, 200) } : {}) });
      }
    }
    return out;
  } catch { return []; }
}

export class MARMediaStore {
  constructor(public readonly dir: string) {}

  private file(sha: string): string {
    if (!HASH.test(sha)) throw new Error('empreinte de média invalide');
    return path.join(this.dir, sha.slice(0, 2), sha);
  }

  public has(sha: string): boolean { return fs.existsSync(this.file(sha)); }

  /** Enregistre un média (idempotent) et renvoie sa référence. */
  public put(data: Uint8Array, meta: { mime?: string; name?: string } = {}): MARMediaRef {
    const sha256 = sha256Hex(data);
    const f = this.file(sha256);
    if (!fs.existsSync(f)) {
      const dir = path.dirname(f);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = `${f}.${crypto.randomBytes(16).toString('hex')}.tmp`;
      let fd: number | undefined;
      let created = false;
      try {
        fd = fs.openSync(tmp, 'wx', 0o600);
        created = true;
        fs.writeFileSync(fd, data);
        fs.fsyncSync(fd);
        fs.closeSync(fd); fd = undefined;
        try { fs.renameSync(tmp, f); created = false; }
        catch (err) { if (!fs.existsSync(f)) throw err; } // un autre processus a écrit le même contenu adressé par hash
      } finally {
        if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* fermeture best effort */ } }
        if (created) { try { fs.unlinkSync(tmp); } catch { /* nettoyage best effort */ } }
      }
    }
    const stored = fs.readFileSync(f);
    if (sha256Hex(stored) !== sha256) throw new Error(`média ${sha256} déjà présent mais altéré sur le disque`);
    return { sha256, bytes: data.byteLength, ...meta };
  }

  /** Lit un média et vérifie son empreinte. undefined s'il est absent ; lève s'il a été modifié. */
  public read(sha: string): Buffer | undefined {
    const f = this.file(sha);
    if (!fs.existsSync(f)) return undefined;
    const data = fs.readFileSync(f);
    if (sha256Hex(data) !== sha) throw new Error(`média ${sha} altéré sur le disque`);
    return data;
  }
}

/**
 * Cherche sur l'appareil des fichiers dont l'empreinte est `wanted` (au plus `maxFiles` fichiers examinés ; seuls ceux de la
 * bonne taille sont lus). Ne suit pas les liens symboliques.
 */
export function marFindMedia(dirs: readonly string[], wanted: readonly MARMediaRef[], maxFiles = 100_000): Map<string, string> {
  const bySize = new Map<number, MARMediaRef[]>();
  for (const w of wanted) bySize.set(w.bytes, [...(bySize.get(w.bytes) ?? []), w]);
  const found = new Map<string, string>();
  let visited = 0;
  const walk = (dir: string, depth: number): void => {
    if (depth > 8 || visited >= maxFiles || found.size === wanted.length) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => byCodepoint(a.name, b.name)); } catch { return; }
    for (const e of entries) {
      if (visited >= maxFiles) return;
      const p = path.join(dir, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) { if (e.name !== 'node_modules' && e.name !== '.git') walk(p, depth + 1); continue; }
      if (!e.isFile()) continue;
      visited++;
      try {
        const candidates = bySize.get(fs.statSync(p).size);
        if (!candidates) continue;
        const sha = sha256Hex(fs.readFileSync(p));
        if (candidates.some((c) => c.sha256 === sha) && !found.has(sha)) found.set(sha, p);
      } catch { /* illisible : ignoré */ }
    }
  };
  for (const d of dirs) walk(d, 0);
  return found;
}
