/**
 * RAG local par défaut : recherche plein texte SQLite FTS5 (classement BM25), sans service externe ni configuration.
 *
 *   const mar = new MAROllama({ model: 'llama3.2', rag: new MARLocalRag() });
 *
 * Il indexe tout seul le texte scellé dans le store (conversations et bibliothèques de documents) : à chaque recherche, il ne
 * traite que les checkpoints apparus depuis la dernière fois. Chaque passage est renvoyé avec sa référence, donc MAR le
 * revérifie contre le contenu scellé avant de l'envoyer au modèle : l'index SQLite n'a pas besoin d'être digne de confiance
 * (un index altéré ne peut faire remonter qu'un passage refusé à la vérification, jamais un faux passage accepté).
 *
 * Moteur : le module intégré `node:sqlite` (Node.js 22.5 ou plus, aucune dépendance native à installer). Node 22 le signale
 * encore comme expérimental sur la sortie d'erreur. Sous Node 20, `new MARLocalRag()` lève une erreur claire : branchez
 * alors un autre RAG (voir MAR_RAG_Interface). Recherche lexicale : elle trouve des mots, pas des synonymes (pour du
 * sémantique, branchez un RAG vectoriel).
 */
import { MARRagError, fitToBudget, parseSealedMessage, type ContextToken, type MARRagContext, type MAR_RAG_Interface } from './rag.js';
import { parentKeyOf, type MARStore } from './store.js';
import type { MARCheckpoint } from './mar-core.js';

interface Statement { run(...p: unknown[]): unknown; get(...p: unknown[]): unknown; all(...p: unknown[]): unknown[] }
interface Database { exec(sql: string): void; prepare(sql: string): Statement; close(): void }

export interface MARLocalRagOptions {
  /** Fichier de l'index. Défaut : `:memory:` (reconstruit à chaque démarrage). Un fichier évite de réindexer. */
  path?: string;
  /** Store à indexer si la recherche n'en reçoit pas (elle en reçoit un par défaut via MAROllama et le proxy). */
  store?: MARStore;
  /** Nombre maximal de passages examinés par recherche, avant découpage au budget. Défaut : 40. */
  maxResults?: number;
}

const WORD = /[\p{L}\p{N}]+/gu;

export class MARLocalRag implements MAR_RAG_Interface {
  private readonly db: Database;
  private readonly store?: MARStore;
  private readonly maxResults: number;
  /** Passages indexés par la dernière synchronisation (utile aux tests et à la supervision). */
  public lastSyncIndexed = 0;

  constructor(options: MARLocalRagOptions = {}) {
    const sqlite = (process as unknown as { getBuiltinModule?: (id: string) => { DatabaseSync: new (path: string) => Database } | undefined }).getBuiltinModule?.('node:sqlite');
    if (!sqlite) throw new MARRagError('MARLocalRag nécessite Node.js 22.5 ou plus (module intégré node:sqlite). Branchez un autre RAG via MAR_RAG_Interface.');
    this.db = new sqlite.DatabaseSync(options.path ?? ':memory:');
    this.store = options.store;
    this.maxResults = options.maxResults ?? 40;
    this.db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS passages USING fts5(text, session UNINDEXED, hash UNINDEXED, idx UNINDEXED, role UNINDEXED, tokenize = 'unicode61 remove_diacritics 2');
      CREATE TABLE IF NOT EXISTS progress (session TEXT PRIMARY KEY, head TEXT NOT NULL, depth INTEGER NOT NULL);
    `);
  }

  /**
   * Indexe les checkpoints de l'onglet apparus depuis la dernière synchronisation. Si l'historique indexé ne figure plus dans
   * la chaîne actuelle (store remplacé, chaîne réécrite), l'onglet est entièrement réindexé. Renvoie le nombre de passages ajoutés.
   */
  public sync(store: MARStore, tab: string): number {
    const head = store.verifiedHead(tab); // lève si la chaîne est corrompue : on n'indexe jamais un historique douteux
    if (!head) return 0;
    const row = this.db.prepare('SELECT head FROM progress WHERE session = ?').get(tab) as { head: string } | undefined;
    if (row?.head === head.hash) return 0;
    const fresh: MARCheckpoint[] = [];
    let found = false;
    for (let cp: MARCheckpoint | undefined = head; cp; ) {
      if (row && cp.hash === row.head) { found = true; break; }
      fresh.push(cp);
      const key = parentKeyOf(cp);
      cp = key === null ? undefined : store.lookup(key);
    }
    const insert = this.db.prepare('INSERT INTO passages (text, session, hash, idx, role) VALUES (?, ?, ?, ?, ?)');
    let added = 0;
    this.db.exec('BEGIN');
    try {
      if (row && !found) this.db.prepare('DELETE FROM passages WHERE session = ?').run(tab);
      for (const cp of fresh.reverse()) {
        (store.contentOf(cp.hash) ?? []).forEach((raw, i) => {
          try {
            const m = parseSealedMessage(raw);
            insert.run(m.content, tab, cp.hash, i, m.role);
            added++;
          } catch { /* message qui n'a pas le format des adaptateurs MAR : non indexable, ignoré */ }
        });
      }
      this.db.prepare('INSERT INTO progress (session, head, depth) VALUES (?, ?, ?) ON CONFLICT(session) DO UPDATE SET head = excluded.head, depth = excluded.depth').run(tab, head.hash, head.depth);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return added;
  }

  async search(query: string, maxTokens: number, context?: MARRagContext): Promise<ContextToken[]> {
    const store = context?.store ?? this.store;
    if (!store) return [];
    const tabs = context?.tabs ?? (context ? [context.tabId] : store.tabs());
    this.lastSyncIndexed = 0;
    for (const t of tabs) this.lastSyncIndexed += this.sync(store, t);

    const all = [...new Set((query.toLowerCase().match(WORD) ?? []))];
    const words = (all.filter((w) => w.length >= 3).length > 0 ? all.filter((w) => w.length >= 3) : all).slice(0, 24);
    if (words.length === 0 || tabs.length === 0) return [];
    // Mots entre guillemets : aucun opérateur FTS5 (AND, NEAR, *, ", :) de la question ne peut être interprété.
    const match = words.map((w) => `"${w}"`).join(' OR ');
    const rows = this.db.prepare(
      `SELECT text, hash, idx, role FROM passages WHERE passages MATCH ? AND session IN (${tabs.map(() => '?').join(',')}) ORDER BY bm25(passages) LIMIT ?`
    ).all(match, ...tabs, this.maxResults) as { text: string; hash: string; idx: number; role: ContextToken['role'] }[];
    return fitToBudget(rows.map((r) => ({ text: r.text, role: r.role, ref: { checkpointHash: r.hash, index: Number(r.idx) } })), maxTokens);
  }

  public stats(): { passages: number; sessions: number } {
    const p = this.db.prepare('SELECT count(*) AS n FROM passages').get() as { n: number };
    const s = this.db.prepare('SELECT count(*) AS n FROM progress').get() as { n: number };
    return { passages: Number(p.n), sessions: Number(s.n) };
  }

  private closed = false;

  /** Idempotent : un test peut fermer dans son corps et de nouveau dans un `finally`. */
  public close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
