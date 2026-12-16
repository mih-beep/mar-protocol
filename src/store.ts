/**
 * Store de contenu de MAR, version disque : interface commune `MARStore`, `MARDiskStore` (lecture paresseuse, RAM bornée)
 * et utilitaires partagés avec `MARContentStore` (en mémoire).
 *
 * Disposition d'un dossier `MARDiskStore` :
 *   meta.json                       format du dossier
 *   checkpoints/ab/<hash>.json      un checkpoint (la PREUVE) ; sa présence valide le scellement
 *   content/ab/<hash>.json          les messages scellés de ce checkpoint (le CONTENU)
 *   index.jsonl                     journal append-only des scellements (audit, et reconstruction des têtes)
 *   heads.json                      tête courante de chaque session (petit, réécrit atomiquement)
 *
 * Ce que le store garantit : rien n'est adopté sans validation complète (preuve, racine de Merkle, maillon parent, pas de
 * branche), et tout est REVÉRIFIÉ à la lecture (empreinte du checkpoint, racine de Merkle du lot, MAC si une clé est donnée).
 * Ce qu'il ne garantit pas : une réécriture cohérente de tout le dossier par quelqu'un qui recalcule toutes les empreintes
 * n'est détectable que par comparaison avec une empreinte de tête gardée ailleurs (ancrage, signature).
 * Un seul processus écrivain à la fois sur un dossier : il n'y a pas de verrou entre processus.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { marHash, marIsHash, marMerkleRoot, marVerifyChain, marVerifyCheckpoint, marVerifyLink, type MARCheckpoint } from './mar-core.js';
import type { MARAgent } from './adapters/mar-agent.js';

export class ContentStoreError extends Error {
  readonly code = 'corrupt-store' as const;
  constructor(message: string) {
    super(`[MAR-Store] ${message}`);
    this.name = 'ContentStoreError';
  }
}

/** Ce qu'un consommateur (adaptateurs, RAG, proxy, historique) attend d'un store. Deux implémentations : mémoire et disque. */
export interface MARStore {
  /** À brancher sur `MARAgent({ onSeal })`. Valide puis adopte un checkpoint et son contenu, ou lève sans rien changer. */
  readonly onSeal: (checkpoint: MARCheckpoint, messages: readonly string[]) => void;
  readonly lookup: (hash: string) => MARCheckpoint | undefined;
  headOf(tabId: string): MARCheckpoint | undefined;
  /** Contenu d'un checkpoint, revérifié contre sa racine de Merkle. undefined s'il est absent ; lève s'il est altéré. */
  contentOf(hash: string): readonly string[] | undefined;
  /** Historique complet d'un onglet, chaîne et lots revérifiés. O(N) : à réserver à l'audit et à l'export. */
  fullHistory(tabId: string): string[];
  /** Tête d'un onglet APRÈS vérification de sa chaîne (lève si corrompue). Mémoïsée par le store disque : O(1) si rien n'a changé. */
  verifiedHead(tabId: string): MARCheckpoint | undefined;
  tabs(): string[];
}

// ---------------------------------------------------------------------------------------------
// Validation partagée
// ---------------------------------------------------------------------------------------------

/** Copie indépendante et gelée d'un checkpoint, validée. */
export function freezeCheckpoint(input: unknown): MARCheckpoint {
  if (typeof input !== 'object' || input === null) throw new ContentStoreError('checkpoint invalide');
  const c = input as Record<string, unknown>;
  const copy: MARCheckpoint = {
    sessionId: c.sessionId as string,
    depth: c.depth as number,
    parentHash: c.parentHash as string | null,
    merkleRoot: c.merkleRoot as string,
    summary: c.summary as string,
    hash: c.hash as string
  };
  if (c.parentSessionHash !== undefined) copy.parentSessionHash = c.parentSessionHash as string;
  if (!marVerifyCheckpoint(copy)) throw new ContentStoreError(`checkpoint ${String(c.hash)} invalide ou altéré`);
  return Object.freeze(copy);
}

/** Copie gelée d'un lot de messages. Refuse tout ce qui n'est pas un tableau de chaînes. */
export function freezeMessages(messages: unknown): readonly string[] {
  if (!Array.isArray(messages) || messages.some((m) => typeof m !== 'string')) {
    throw new ContentStoreError('contenu scellé invalide : tableau de chaînes attendu');
  }
  return Object.freeze([...messages] as string[]);
}

/** Racine de Merkle d'un lot de messages. Un message non encodable (surrogate isolé) est refusé. */
export function rootOf(messages: readonly string[]): string {
  try {
    return marMerkleRoot(messages.map((m) => marHash(m)));
  } catch (err) {
    throw new ContentStoreError(`contenu scellé invalide : ${(err as Error).message}`);
  }
}

/** Clé du maillon parent d'un checkpoint : sa propre chaîne, ou la tête de la session parente pour une genèse liée. */
export function parentKeyOf(cp: MARCheckpoint): string | null {
  return cp.parentHash ?? cp.parentSessionHash ?? null;
}

/**
 * Synchronise l'onglet d'un agent avec la tête du store (après vérification de la chaîne par le store) : à appeler avant
 * de sceller. Évite de revérifier toute la chaîne à chaque tour quand l'agent est déjà à jour.
 */
export function marSyncTab(agent: MARAgent, store: MARStore, tabId: string): void {
  const head = store.verifiedHead(tabId);
  if (!head) return;
  const current = agent.getHead(tabId);
  if (current?.hash === head.hash) return;
  if (current) agent.closeTab(tabId, { discardPending: true }); // agent en retard sur le store : on repart de la tête vérifiée
  agent.restoreTab(tabId, head); // la chaîne vient d'être vérifiée par le store
}

export interface MARIntegrityReport {
  tab: string;
  ok: boolean;
  depth?: number;
  messages?: number;
  error?: string;
}

/** Intégrité globale : chaque onglet du store est revérifié (chaîne, puis, avec `deep`, chaque lot). */
export function marVerifyAll(store: MARStore, options: { deep?: boolean } = {}): MARIntegrityReport[] {
  return store.tabs().sort().map((tab) => {
    try {
      const head = store.verifiedHead(tab);
      const messages = options.deep ? store.fullHistory(tab).length : undefined;
      return { tab, ok: true, depth: head?.depth, ...(messages === undefined ? {} : { messages }) };
    } catch (err) {
      return { tab, ok: false, error: (err as Error).message };
    }
  });
}

// ---------------------------------------------------------------------------------------------
// Store disque
// ---------------------------------------------------------------------------------------------

const FORMAT = 'MAR-DISK/1';
const MIN_HMAC_BYTES = 32;

export interface MARDiskStoreOptions {
  /** Dossier du store (créé s'il n'existe pas). */
  dir: string;
  /** Clé HMAC (32 octets minimum) : authentifie chaque checkpoint et le fichier des têtes. */
  hmacKey?: string | Uint8Array;
  /** fsync à chaque écriture. Défaut : true. Mettre false pour un import massif ou des tests : plus rapide, moins durable. */
  durable?: boolean;
  /** Plafond du cache de contenu, en octets de texte. Défaut : 2 Mio. */
  cacheBytes?: number;
  /** Plafond du cache de checkpoints, en entrées. Défaut : 1024. */
  cacheCheckpoints?: number;
}

interface IndexEntry {
  seq: number;
  hash: string;
  session: string;
  depth: number;
  parent: string | null;
  at: string;
}

export class MARDiskStore implements MARStore {
  private readonly dir: string;
  private readonly key?: Buffer;
  private readonly durable: boolean;
  private readonly cacheBytesMax: number;
  private readonly cacheCpMax: number;
  private readonly heads = new Map<string, string>();
  private readonly verified = new Map<string, string>(); // onglet -> tête dont la chaîne a été vérifiée dans ce processus
  private readonly cpCache = new Map<string, MARCheckpoint>();
  private readonly contentCache = new Map<string, readonly string[]>();
  private contentCacheBytes = 0;
  private seq = 0;
  private tmpSeq = 0;

  constructor(options: MARDiskStoreOptions) {
    this.dir = path.resolve(options.dir);
    this.durable = options.durable ?? true;
    this.cacheBytesMax = options.cacheBytes ?? 2 * 2 ** 20;
    this.cacheCpMax = options.cacheCheckpoints ?? 1024;
    if (options.hmacKey !== undefined) {
      const k = typeof options.hmacKey === 'string' ? Buffer.from(options.hmacKey, 'utf8') : Buffer.from(options.hmacKey);
      if (k.length < MIN_HMAC_BYTES) throw new ContentStoreError(`hmacKey : ${MIN_HMAC_BYTES} octets minimum (reçu : ${k.length})`);
      this.key = k;
    }
    this.open();
  }

  // --- chemins et écriture ---------------------------------------------------------------------------------------
  private cpPath(hash: string): string { return path.join(this.dir, 'checkpoints', hash.slice(0, 2), `${hash}.json`); }
  private contentPath(hash: string): string { return path.join(this.dir, 'content', hash.slice(0, 2), `${hash}.json`); }
  private mac(data: string): string { return crypto.createHmac('sha256', this.key!).update(data).digest('hex'); }
  private macOk(data: string, mac: unknown): boolean {
    if (typeof mac !== 'string' || !/^[0-9a-f]{64}$/.test(mac)) return false;
    return crypto.timingSafeEqual(Buffer.from(this.mac(data), 'hex'), Buffer.from(mac, 'hex'));
  }

  private writeAtomic(file: string, data: string): void {
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${++this.tmpSeq}.tmp`;
    let fd: number | undefined;
    let created = false;
    try {
      fd = fs.openSync(tmp, 'wx', 0o600);
      created = true;
      fs.writeSync(fd, data);
      if (this.durable) fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(tmp, file);
      created = false;
      if (this.durable && process.platform !== 'win32') {
        const dfd = fs.openSync(dir, 'r');
        try {
        try { fs.fsyncSync(dfd); } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code !== 'EINVAL' && code !== 'ENOTSUP') throw err;
        }
      } finally { fs.closeSync(dfd); }
      }
    } catch (err) {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* fermeture best effort */ } }
      if (created) { try { fs.unlinkSync(tmp); } catch { /* nettoyage best effort */ } }
      throw err;
    }
  }

  private readJson(file: string): unknown {
    let raw: string;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw err;
    }
    try {
      return JSON.parse(raw);
    } catch {
      throw new ContentStoreError(`fichier illisible (JSON invalide) : ${path.relative(this.dir, file)}`);
    }
  }

  // --- ouverture et reprise sur incident -------------------------------------------------------------------------
  private open(): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const metaFile = path.join(this.dir, 'meta.json');
    const meta = this.readJson(metaFile) as { format?: string } | undefined;
    if (meta === undefined) this.writeAtomic(metaFile, JSON.stringify({ format: FORMAT }));
    else if (meta.format !== FORMAT) throw new ContentStoreError(`format de dossier inconnu : ${String(meta.format)}`);

    const stored = this.readHeads();
    // Le journal est écrit AVANT les têtes : après un arrêt brutal, il peut avoir une longueur d'avance.
    const latest = new Map<string, IndexEntry>();
    this.scanIndex((e) => { latest.set(e.session, e); this.seq = e.seq + 1; });

    let changed = false;
    if (stored) for (const [s, h] of stored) this.heads.set(s, h);
    for (const [session, entry] of latest) {
      const current = this.heads.get(session);
      if (current === entry.hash) continue;
      if (current === undefined) {
        if (this.lookup(entry.hash) === undefined) continue; // scellement interrompu avant l'écriture du checkpoint : ignoré
        this.heads.set(session, entry.hash);
        changed = true;
      } else {
        const lc = this.lookup(entry.hash);
        if (lc && lc.parentHash === current) { this.heads.set(session, entry.hash); changed = true; }
        else if (lc && (this.lookup(current)?.depth ?? -1) >= lc.depth) continue; // têtes en avance sur le journal
        else if (lc) throw new ContentStoreError(`journal et têtes incohérents pour ${session}`);
      }
    }
    for (const [session, hash] of this.heads) {
      const cp = this.lookup(hash);
      if (!cp || cp.sessionId !== session) throw new ContentStoreError(`tête manquante ou incohérente pour ${session}`);
    }
    if (changed || (!stored && this.heads.size > 0)) this.writeHeads();
  }

  private readHeads(): Map<string, string> | undefined {
    const raw = this.readJson(path.join(this.dir, 'heads.json')) as { format?: string; heads?: Record<string, string>; mac?: string } | undefined;
    if (raw === undefined) return undefined;
    if (raw.format !== FORMAT || typeof raw.heads !== 'object' || raw.heads === null) throw new ContentStoreError('heads.json invalide');
    if (this.key && !this.macOk(JSON.stringify(raw.heads), raw.mac)) throw new ContentStoreError('heads.json : authentification (MAC) refusée');
    const out = new Map<string, string>();
    for (const [s, h] of Object.entries(raw.heads)) {
      if (!marIsHash(h)) throw new ContentStoreError(`heads.json : empreinte invalide pour ${s}`);
      out.set(s, h);
    }
    return out;
  }

  private writeHeads(): void {
    const heads = Object.fromEntries([...this.heads].sort(([a], [b]) => (a < b ? -1 : 1)));
    this.writeAtomic(path.join(this.dir, 'heads.json'), JSON.stringify({ format: FORMAT, heads, ...(this.key ? { mac: this.mac(JSON.stringify(heads)) } : {}) }));
  }

  /** Lit le journal par blocs : la mémoire ne dépend pas de sa longueur. */
  private scanIndex(cb: (e: IndexEntry) => void): void {
    const file = path.join(this.dir, 'index.jsonl');
    let fd: number;
    try { fd = fs.openSync(file, 'r'); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    try {
      const buf = Buffer.alloc(1 << 20);
      let tail = '';
      let n: number;
      while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
        const lines = (tail + buf.toString('utf8', 0, n)).split('\n');
        tail = lines.pop() ?? '';
        for (const line of lines) if (line) this.parseIndexLine(line, cb);
      }
      // une dernière ligne sans saut de ligne = écriture interrompue : ignorée
    } finally {
      fs.closeSync(fd);
    }
  }

  private parseIndexLine(line: string, cb: (e: IndexEntry) => void): void {
    let e: IndexEntry;
    try { e = JSON.parse(line) as IndexEntry; } catch { throw new ContentStoreError('index.jsonl : ligne illisible'); }
    if (typeof e?.session !== 'string' || !marIsHash(e.hash) || !Number.isSafeInteger(e.seq)) throw new ContentStoreError('index.jsonl : entrée invalide');
    cb(e);
  }

  // --- API MARStore ----------------------------------------------------------------------------------------------
  public readonly onSeal = (cp: MARCheckpoint, messages: readonly string[]): void => {
    const copy = freezeCheckpoint(cp);
    const msgs = freezeMessages(messages);
    if (rootOf(msgs) !== copy.merkleRoot) throw new ContentStoreError(`contenu ne correspondant pas à la preuve du checkpoint ${copy.hash}`);
    const key = parentKeyOf(copy);
    if (key !== null) {
      const parent = this.lookup(key);
      if (parent === undefined || !marVerifyLink(copy, parent)) throw new ContentStoreError(`maillon manquant ou invalide au checkpoint ${copy.hash}`);
    }
    const current = this.heads.get(copy.sessionId);
    if (current !== undefined && current !== copy.hash && current !== copy.parentHash) {
      throw new ContentStoreError(`branche refusée pour ${copy.sessionId} : la tête courante n'est pas le parent`);
    }
    // Ordre d'écriture : contenu, puis checkpoint (sa présence valide le scellement), puis journal, puis têtes.
    if (!fs.existsSync(this.contentPath(copy.hash))) this.writeAtomic(this.contentPath(copy.hash), JSON.stringify(msgs));
    if (!fs.existsSync(this.cpPath(copy.hash))) {
      this.writeAtomic(this.cpPath(copy.hash), JSON.stringify({ cp: copy, ...(this.key ? { mac: this.mac(copy.hash) } : {}) }));
    }
    if (current !== copy.hash) {
      const entry: IndexEntry = { seq: this.seq, hash: copy.hash, session: copy.sessionId, depth: copy.depth, parent: copy.parentHash, at: new Date().toISOString() };
      const fd = fs.openSync(path.join(this.dir, 'index.jsonl'), 'a', 0o600);
      try {
        fs.writeSync(fd, JSON.stringify(entry) + '\n');
        if (this.durable) fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      this.seq++;
      this.heads.set(copy.sessionId, copy.hash);
      this.writeHeads();
    }
    this.remember(copy);
  };

  public readonly lookup = (hash: string): MARCheckpoint | undefined => {
    if (!marIsHash(hash)) return undefined;
    const cached = this.cpCache.get(hash);
    if (cached) { this.cpCache.delete(hash); this.cpCache.set(hash, cached); return cached; }
    const rec = this.readJson(this.cpPath(hash)) as { cp?: unknown; mac?: string } | undefined;
    if (rec === undefined) return undefined;
    const cp = freezeCheckpoint(rec.cp);
    if (cp.hash !== hash) throw new ContentStoreError(`checkpoint ${hash} altéré (nom de fichier et empreinte différents)`);
    if (this.key && !this.macOk(hash, rec.mac)) throw new ContentStoreError(`checkpoint ${hash} : authentification (MAC) refusée`);
    this.remember(cp);
    return cp;
  };

  private remember(cp: MARCheckpoint): void {
    this.cpCache.delete(cp.hash);
    this.cpCache.set(cp.hash, cp);
    while (this.cpCache.size > this.cacheCpMax) this.cpCache.delete(this.cpCache.keys().next().value as string);
  }

  public headOf(tabId: string): MARCheckpoint | undefined {
    const h = this.heads.get(tabId);
    if (h === undefined) return undefined;
    const cp = this.lookup(h);
    if (!cp) throw new ContentStoreError(`tête ${h} absente du disque pour ${tabId}`);
    return cp;
  }

  public contentOf(hash: string): readonly string[] | undefined {
    const cp = this.lookup(hash);
    if (!cp) return undefined;
    const cached = this.contentCache.get(hash);
    if (cached) { this.contentCache.delete(hash); this.contentCache.set(hash, cached); return cached; }
    const raw = this.readJson(this.contentPath(hash));
    if (raw === undefined) throw new ContentStoreError(`contenu scellé absent du disque pour ${hash}`);
    const msgs = freezeMessages(raw);
    if (rootOf(msgs) !== cp.merkleRoot) throw new ContentStoreError(`contenu altéré pour ${hash}`);
    const size = msgs.reduce((n, m) => n + m.length, 0);
    if (size <= this.cacheBytesMax) {
      this.contentCache.set(hash, msgs);
      this.contentCacheBytes += size;
      while (this.contentCacheBytes > this.cacheBytesMax) {
        const oldest = this.contentCache.keys().next().value as string;
        this.contentCacheBytes -= (this.contentCache.get(oldest) ?? []).reduce((n, m) => n + m.length, 0);
        this.contentCache.delete(oldest);
      }
    }
    return msgs;
  }

  public verifiedHead(tabId: string): MARCheckpoint | undefined {
    const head = this.headOf(tabId);
    if (!head) return undefined;
    const done = this.verified.get(tabId);
    if (done === head.hash) return head;
    let ok = false;
    try {
      const prev = done !== undefined && head.parentHash === done ? this.lookup(done) : undefined;
      // incrémental : seul le nouveau maillon est vérifié ; sinon, première vérification de l'onglet dans ce processus (O(d) lectures)
      ok = prev !== undefined ? marVerifyLink(head, prev) : marVerifyChain(head, this.lookup);
    } catch (err) {
      throw new ContentStoreError(`chaîne illisible pour ${tabId} : ${(err as Error).message}`);
    }
    if (!ok) throw new ContentStoreError(`chaîne corrompue pour ${tabId}`);
    this.verified.set(tabId, head.hash);
    return head;
  }

  public fullHistory(tabId: string): string[] {
    const parts: (readonly string[])[] = [];
    for (let cp = this.verifiedHead(tabId); cp; ) {
      const msgs = this.contentOf(cp.hash);
      if (!msgs) throw new ContentStoreError(`contenu scellé absent au checkpoint ${cp.hash}`);
      parts.push(msgs);
      const key = parentKeyOf(cp);
      cp = key === null ? undefined : this.lookup(key);
    }
    return parts.reverse().flat();
  }

  public tabs(): string[] { return [...this.heads.keys()]; }

  /** Nombre de scellements journalisés et état des caches (pour surveiller l'empreinte mémoire). */
  public stats(): { checkpoints: number; tabs: number; cachedCheckpoints: number; cachedContentBytes: number } {
    return { checkpoints: this.seq, tabs: this.heads.size, cachedCheckpoints: this.cpCache.size, cachedContentBytes: this.contentCacheBytes };
  }
}
