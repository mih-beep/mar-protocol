/**
 * Ancrage : fixer une empreinte à un instant, hors du fichier qu'elle protège.
 *
 * Ce module définit l'INTERFACE d'ancrage (MARAnchor) et une implémentation locale (MARAnchorLog).
 * Limite assumée : MARAnchorLog utilise l'horloge locale et un fichier local. Il détecte la réécriture
 * de l'historique des ancrages (journal chaîné par hash), mais ne prouve PAS la date face à un tiers.
 * Pour une preuve de date opposable, branchez un adaptateur MARAnchor vers un service tiers
 * (autorité d'horodatage RFC 3161, ancrage public) ; ou publiez régulièrement `head()` ailleurs.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { MAR_ZERO_HASH, marHash, marIsHash } from './mar-core.js';

export interface MARAnchorReceipt {
  /** Empreinte ancrée. */
  hash: string;
  /** Instant déclaré par le fournisseur d'ancrage (ISO 8601). */
  anchoredAt: string;
  provider: string;
  /** Preuve propre au fournisseur (ici : empreinte de l'entrée du journal). */
  proof: string;
}

export interface MARAnchor {
  readonly provider: string;
  anchor(hash: string): Promise<MARAnchorReceipt>;
  verify(hash: string, receipt: MARAnchorReceipt): Promise<boolean>;
}

export class MARAnchorError extends Error {
  constructor(message: string) {
    super(`[MAR-Anchor] ${message}`);
    this.name = 'MARAnchorError';
  }
}

interface LogEntry {
  seq: number;
  hash: string;
  anchoredAt: string;
  prev: string;
  entryHash: string;
}

const entryHashOf = (e: Omit<LogEntry, 'entryHash'>): string => marHash(JSON.stringify([e.seq, e.hash, e.anchoredAt, e.prev]));

/** Journal d'ancrage local : une ligne JSON par entrée, chaque entrée liée à la précédente. Append-only. */
export class MARAnchorLog implements MARAnchor {
  readonly provider = 'mar-local-log';
  private queue: Promise<void> = Promise.resolve();
  private filePath: string;
  private now: () => Date;

  constructor(filePath: string, now: () => Date = () => new Date()) {
    this.filePath = path.resolve(filePath);
    this.now = now;
  }

  public anchor(hash: string): Promise<MARAnchorReceipt> {
    if (!marIsHash(hash)) return Promise.reject(new MARAnchorError('empreinte invalide'));
    const run = this.queue.then(() => this.append(hash));
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  /** Vrai si le journal est intact et contient exactement cette entrée. Ne lève jamais. */
  public async verify(hash: string, receipt: MARAnchorReceipt): Promise<boolean> {
    try {
      if (receipt.provider !== this.provider || receipt.hash !== hash) return false;
      const entries = await this.readEntries();
      return entries.some((e) => e.entryHash === receipt.proof && e.hash === hash && e.anchoredAt === receipt.anchoredAt);
    } catch {
      return false;
    }
  }

  /** Empreinte de la dernière entrée (ou 64 zéros si vide) : à publier ailleurs pour rendre le journal opposable. */
  public async head(): Promise<string> {
    const entries = await this.readEntries();
    return entries.length === 0 ? MAR_ZERO_HASH : entries[entries.length - 1].entryHash;
  }

  private async readEntries(): Promise<LogEntry[]> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, 'utf8');
    } catch (err: any) {
      if (err?.code === 'ENOENT') return [];
      throw err;
    }
    const lines = raw.split('\n').filter((l) => l.length > 0);
    const out: LogEntry[] = [];
    let prev = MAR_ZERO_HASH;
    for (const [i, line] of lines.entries()) {
      let e: LogEntry;
      try {
        e = JSON.parse(line) as LogEntry;
      } catch {
        throw new MARAnchorError(`journal corrompu à la ligne ${i + 1} (JSON invalide)`);
      }
      const ok =
        typeof e === 'object' && e !== null && e.seq === i && marIsHash(e.hash) && typeof e.anchoredAt === 'string' &&
        e.prev === prev && marIsHash(e.entryHash) && entryHashOf(e) === e.entryHash;
      if (!ok) throw new MARAnchorError(`journal corrompu ou réécrit à l'entrée ${i}`);
      out.push(e);
      prev = e.entryHash;
    }
    return out;
  }

  private async append(hash: string): Promise<MARAnchorReceipt> {
    const entries = await this.readEntries(); // refuse d'ajouter à un journal déjà corrompu
    const base = {
      seq: entries.length,
      hash,
      anchoredAt: this.now().toISOString(),
      prev: entries.length === 0 ? MAR_ZERO_HASH : entries[entries.length - 1].entryHash
    };
    const entry: LogEntry = { ...base, entryHash: entryHashOf(base) };
    await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const fh = await fs.open(this.filePath, 'a', 0o600);
    try {
      await fh.writeFile(JSON.stringify(entry) + '\n', 'utf8');
      await fh.sync();
    } finally {
      await fh.close();
    }
    return { hash, anchoredAt: entry.anchoredAt, provider: this.provider, proof: entry.entryHash };
  }
}
