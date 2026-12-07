import { marHash, marIsHash } from '../mar-core.js';

interface LocalRecord {
  path: string;
  hash: string;
  timestamp: number;
}

/** Forme exacte d'un pointeur exporté : empreinte, deux-points, entier décimal sans signe (pas d'exposant, pas d'espace). */
const POINTER_FORMAT = /^([0-9a-f]{64}):(0|[1-9][0-9]*)$/;

/** Horodatage acceptable : entier sans signe qui survit à un aller-retour texte. */
function checkTimestamp(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`[MAR-Local] Horodatage invalide : ${String(value)}`);
  }
  return value;
}

/** Pointer Storage : {path, hash, timestamp}, jamais le contenu. */
export class MARLocal {
  private index = new Map<string, LocalRecord>();

  public indexFile(filePath: string, fileContent: string, timestamp: number = Date.now()) {
    if (typeof filePath !== 'string' || filePath.length === 0) throw new Error('[MAR-Local] Chemin invalide');
    const ts = checkTimestamp(timestamp);
    const hash = marHash(fileContent);
    this.index.set(filePath, { path: filePath, hash, timestamp: ts });
    return { indexed: true as const, hash, timestamp: ts };
  }

  /** null = fichier non indexé ; sinon verified true/false. Le contenu courant est fourni par l'appelant (l'adaptateur ne fait aucun I/O). */
  public retrieveFile(filePath: string, currentDiskContent: string) {
    const record = this.index.get(filePath);
    if (!record) return null;

    const currentHash = marHash(currentDiskContent);
    if (currentHash !== record.hash) {
      return {
        verified: false as const,
        error: 'Integrity compromised: File changed on disk',
        path: filePath,
        expectedHash: record.hash,
        actualHash: currentHash
      };
    }
    return { verified: true as const, content: currentDiskContent };
  }

  /** Export pour MARStorage.pointers : chemin -> "<hash>:<timestamp>". */
  public toPointers(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const r of this.index.values()) out[r.path] = `${r.hash}:${r.timestamp}`;
    return out;
  }

  /**
   * Remplace l'index par les pointeurs fournis. Toutes les entrées sont validées dans une table temporaire ;
   * si une seule est invalide, l'exception est levée et l'index précédent reste intact.
   */
  public loadPointers(pointers: Record<string, string>): void {
    const next = new Map<string, LocalRecord>();
    for (const [p, v] of Object.entries(pointers)) {
      const match = typeof v === 'string' && p.length > 0 ? POINTER_FORMAT.exec(v) : null;
      if (!match || !marIsHash(match[1])) throw new Error(`[MAR-Local] Pointer invalide pour ${p}`);
      const timestamp = Number(match[2]);
      if (!Number.isSafeInteger(timestamp)) throw new Error(`[MAR-Local] Pointer invalide pour ${p}`);
      next.set(p, { path: p, hash: match[1], timestamp });
    }
    this.index = next;
  }
}
