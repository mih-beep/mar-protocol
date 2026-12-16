/**
 * Synchronisation LOCALE de deux fichiers `.mar` : une opération sur deux fichiers, rien d'autre.
 *
 * Pas de cloud, pas de serveur, pas d'API, pas de réseau. Copier les fichiers entre appareils (clé USB, SFTP, WebDAV, e-mail…)
 * reste à la charge de l'utilisateur : la synchronisation réseau est hors périmètre.
 *
 * Règles (celles de l'import) : une session absente d'un côté est ajoutée ; une session identique ne change pas ; si un côté prolonge
 * l'autre, le plus avancé gagne (aucune donnée n'est perdue) ; si les deux ont divergé (même identifiant de session, historiques
 * différents) c'est un CONFLIT : on garde le premier, le second, ou on annule tout. Les fichiers d'origine ne sont jamais modifiés :
 * le résultat est un NOUVEAU fichier. Il n'est pas signé par les signataires d'origine (leur signature porte sur un autre contenu) :
 * signez-le vous-même (`signingKey`). Les caches KV ne sont pas repris (ils se recalculent depuis la source brute).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { MARContentStore } from './content-store.js';
import { MARMediaStore } from './media.js';
import { marExportFile, marImportFile, marReadFile, MARFileError, type MARTrustOptions } from './mar-file.js';
import { parentKeyOf } from './store.js';
import { removeTree } from './portable.js';


export type MARSyncChoice = 'first' | 'second' | 'abort';
export type MARSyncStatus = 'only-first' | 'only-second' | 'identical' | 'first-ahead' | 'second-ahead' | 'conflict';

export interface MARSyncSession { id: string; status: MARSyncStatus; /** Pour un conflit : ce qui a été gardé. */ kept?: 'first' | 'second' }
export interface MARSyncOptions {
  /** Que faire des sessions en conflit. Défaut : 'abort'. Une fonction reçoit la liste des conflits et choisit UNE fois pour tous. */
  onConflict?: MARSyncChoice | ((conflicts: string[]) => MARSyncChoice | Promise<MARSyncChoice>);
  trustFirst?: MARTrustOptions;
  trustSecond?: MARTrustOptions;
  agent?: string;
  signingKey?: string;
  signingKeys?: readonly string[];
  now?: Date;
}
export interface MARSyncResult { bytes: Buffer; sessions: MARSyncSession[]; conflicts: string[]; changedFirst: boolean; changedSecond: boolean }

export async function marSyncFiles(first: Buffer, second: Buffer, options: MARSyncOptions = {}): Promise<MARSyncResult> {
  const a = marReadFile(first, {}, options.trustFirst), b = marReadFile(second, {}, options.trustSecond); // tout est vérifié avant toute fusion
  const ha = new Map(a.manifest.sessions.map((s) => [s.id, s.head])), hb = new Map(b.manifest.sessions.map((s) => [s.id, s.head]));
  const chainOf = (c: ReturnType<typeof marReadFile>, hash: string): Set<string> => {
    const out = new Set<string>();
    for (let cur = c.checkpoints.get(hash)?.cp; cur && !out.has(cur.hash); ) { out.add(cur.hash); const k = parentKeyOf(cur); cur = k === null ? undefined : c.checkpoints.get(k)?.cp; }
    return out;
  };
  const sessions: MARSyncSession[] = [];
  for (const id of [...new Set([...ha.keys(), ...hb.keys()])].sort()) {
    const x = ha.get(id), y = hb.get(id);
    if (x && !y) sessions.push({ id, status: 'only-first' });
    else if (!x && y) sessions.push({ id, status: 'only-second' });
    else if (x!.hash === y!.hash) sessions.push({ id, status: 'identical' });
    else if (chainOf(b, y!.hash).has(x!.hash)) sessions.push({ id, status: 'second-ahead' });
    else if (chainOf(a, x!.hash).has(y!.hash)) sessions.push({ id, status: 'first-ahead' });
    else sessions.push({ id, status: 'conflict' });
  }
  const conflicts = sessions.filter((s) => s.status === 'conflict').map((s) => s.id);
  let choice: MARSyncChoice = 'first';
  if (conflicts.length > 0) {
    const o = options.onConflict ?? 'abort';
    choice = typeof o === 'function' ? await o(conflicts) : o;
    if (choice === 'abort') throw new MARFileError(`Synchronisation annulée : ${conflicts.length} session(s) ont divergé (${conflicts.join(', ')}). Aucun fichier n'a été modifié.`);
    for (const s of sessions) if (s.status === 'conflict') s.kept = choice;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mar-sync-'));
  try {
    const store = new MARContentStore();
    const media = new MARMediaStore(path.join(tmp, 'media'));
    // Le fichier prioritaire est importé en premier ; l'autre n'ajoute que ce qui manque, et garde le local en cas de conflit.
    const [prime, other] = choice === 'second' ? [second, first] : [first, second];
    await marImportFile(prime, { store, media, onConflict: 'abort' });
    await marImportFile(other, { store, media, onConflict: 'keep' });
    const includeMedia = a.manifest.media.some((m) => m.included) || b.manifest.media.some((m) => m.included);
    const res = await marExportFile(store, { sessions: 'all', agent: options.agent, media, includeMedia, signingKey: options.signingKey, signingKeys: options.signingKeys, now: options.now });
    const changedFirst = sessions.some((s) => s.status === 'only-second' || s.status === 'second-ahead' || (s.status === 'conflict' && choice === 'second'));
    const changedSecond = sessions.some((s) => s.status === 'only-first' || s.status === 'first-ahead' || (s.status === 'conflict' && choice === 'first'));
    return { bytes: res.bytes, sessions, conflicts, changedFirst, changedSecond };
  } finally { removeTree(tmp); }
}
