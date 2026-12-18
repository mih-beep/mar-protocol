/**
 * RAG sémantique : retrouve les passages par le sens (embeddings), seul ou fusionné avec une recherche par mots (RRF).
 *
 *   const rag = new MARSemanticRag({ embeddings, storage: new MARVectorStore({ dir }), hybrid: new MARLocalRag(), store });
 *   const mar = new MAROllama({ model: 'llama3.2', rag, store });
 *
 * Fonctionnement :
 *  - Indexation : chaque message scellé est découpé en chunks (paragraphe → phrase → espace, ~1 800 caractères, 220 de
 *    chevauchement), chaque chunk est vectorisé et stocké avec l'empreinte de son message (voir vector-store.ts). Seuls les
 *    lots apparus depuis la dernière indexation sont traités.
 *  - Recherche : la question est vectorisée, le cosinus classe les chunks, un passage par message est gardé (son meilleur chunk).
 *    En mode hybride, ce classement et celui de la recherche par mots sont fusionnés par RRF (score = Σ 1/(60 + rang)).
 *  - Vérification MAR : chaque chunk est relu dans le store scellé (lot revérifié contre sa racine de Merkle), et son texte doit
 *    correspondre à son empreinte et à sa position. Un chunk altéré est écarté. Le passage final passe ensuite par la
 *    vérification standard de MAR (`verifyContextTokens`).
 *  - Repli : en mode hybride, si la partie sémantique échoue (Ollama injoignable, index périmé), la recherche par mots répond
 *    seule et l'erreur est gardée dans `lastError` pour l'interface. Rien n'est caché. En mode sémantique seul, l'erreur remonte.
 */
import { createHash } from 'node:crypto';
import { MARRagError, fitToBudget, parseSealedMessage, verifyContextTokens, type ContextToken, type MARRagContext, type MAR_RAG_Interface, type MARRagRef } from './rag.js';
import { parentKeyOf, type MARStore } from './store.js';
import type { MARCheckpoint } from './mar-core.js';
import type { EmbeddingFingerprint, MAREmbeddings } from './embeddings.js';
import { MARVectorStore, MARVectorStoreError, type VectorHit } from './vector-store.js';

/** Taille d'un chunk, en caractères (le SDK n'a pas de tokenizer : 1 800 caractères ≈ 500 tokens en français). */
export const CHUNK_SIZE = 1800;
/** Chevauchement entre chunks consécutifs, en caractères (≈ 64 tokens). */
export const CHUNK_OVERLAP = 220;
/** Constante RRF standard. */
export const RRF_K = 60;
const EMBED_BATCH = 16;

const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');
const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;
const isSpace = (c: string | undefined) => c !== undefined && /\s/.test(c);

export interface TextChunk {
  text: string;
  /** Position de départ dans le texte source (caractères UTF-16). */
  offset: number;
  length: number;
}

export interface ChunkOptions {
  size?: number;
  overlap?: number;
}

/** Ne coupe jamais entre les deux moitiés d'une paire de substitution (emoji, certains caractères rares). */
function splitSafe(text: string, pos: number): number {
  if (pos > 0 && pos < text.length && isHigh(text.charCodeAt(pos - 1)) && isLow(text.charCodeAt(pos))) return pos - 1;
  return pos;
}

/** Meilleure coupure avant `end` : paragraphe, puis fin de phrase, puis espace, jamais avant la moitié du chunk. */
function cutBefore(text: string, start: number, end: number): number {
  const lo = start + Math.floor((end - start) / 2);
  const para = text.lastIndexOf('\n\n', end - 2);
  if (para >= lo) return para + 2;
  for (let i = end - 1; i >= lo; i--) {
    const c = text[i];
    if ((c === '.' || c === '!' || c === '?' || c === '…') && isSpace(text[i + 1])) return i + 1;
  }
  for (let i = end - 1; i >= lo; i--) {
    if (isSpace(text[i])) return splitSafe(text, i);
  }
  return splitSafe(text, end);
}

/** Début du chunk suivant : premier espace dans les 40 caractères qui suivent la zone de chevauchement, sinon la position brute. */
function alignStart(text: string, pos: number, end: number): number {
  for (let i = pos; i < Math.min(pos + 40, end); i++) {
    if (isSpace(text[i])) return i + 1;
  }
  return splitSafe(text, pos);
}

/**
 * Découpe un texte en chunks qui se recouvrent. Chaque chunk garde sa position exacte (`offset`, `length`) : le texte est
 * `source.slice(offset, offset + length)`, sans transformation. Le texte vide donne []. Ne boucle jamais.
 */
export function chunkText(text: string, options: ChunkOptions = {}): TextChunk[] {
  const size = options.size ?? CHUNK_SIZE;
  const overlap = options.overlap ?? CHUNK_OVERLAP;
  if (!Number.isSafeInteger(size) || size < 200) throw new MARRagError('taille de chunk invalide (entier, au moins 200 caractères)');
  if (!Number.isSafeInteger(overlap) || overlap < 0 || overlap * 2 >= size) throw new MARRagError('chevauchement invalide (entier, inférieur à la moitié de la taille)');
  const out: TextChunk[] = [];
  const n = text.length;
  let start = 0;
  while (start < n) {
    let end = Math.min(start + size, n);
    if (end < n) end = cutBefore(text, start, end);
    out.push({ text: text.slice(start, end), offset: start, length: end - start });
    if (end >= n) break;
    let next = alignStart(text, Math.max(0, end - overlap), end);
    if (next <= start || next >= end) next = end; // progression garantie
    start = next;
  }
  return out;
}

export interface MARSemanticRagOptions {
  embeddings: MAREmbeddings;
  storage: MARVectorStore;
  /** Recherche par mots (FTS5 : MARLocalRag). Présente : mode hybride (RRF). Absente : sémantique seule. */
  hybrid?: MAR_RAG_Interface;
  /** Store à indexer si la recherche n'en reçoit pas dans son contexte (comme MARLocalRag). */
  store?: MARStore;
  chunkSize?: number;
  overlap?: number;
  /** Nombre de messages gardés par le classement sémantique (un passage par message). Défaut : 40. */
  topK?: number;
}

export interface SemanticError {
  code: string;
  message: string;
}

export interface SemanticSearchReport {
  at: string;
  /** La partie sémantique a-t-elle répondu ? */
  semantic: boolean;
  /** Mode hybride (fusion RRF) actif ? */
  hybrid: boolean;
  returned: number;
  /** Passages écartés par la vérification MAR (chunk altéré, texte différent...). */
  rejected: number;
}

export interface IndexProgress {
  done: number;
  total: number;
}

export interface IndexResult {
  /** Chunks ajoutés à l'index. */
  indexed: number;
  /** Messages sans contenu indexable (vides ou d'un autre format). */
  skipped: number;
  /** Lots illisibles (altérés) : ignorés et comptés, jamais indexés. */
  errors: number;
}

interface Ranked {
  key: string;
  cosine: number;
  token: ContextToken;
}

interface Pending {
  index: number;
  messageHash: string;
  chunk: TextChunk;
}

interface Plan {
  head: MARCheckpoint;
  fresh: MARCheckpoint[];
  reset: boolean;
}

const errorCode = (err: unknown): string => {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'unknown';
};

export class MARSemanticRag implements MAR_RAG_Interface {
  private readonly embeddings: MAREmbeddings;
  private readonly storage: MARVectorStore;
  private readonly hybrid?: MAR_RAG_Interface;
  private readonly store?: MARStore;
  private readonly chunkOpts: ChunkOptions;
  private readonly topK: number;
  private fp?: Promise<EmbeddingFingerprint>;
  private queue: Promise<unknown> = Promise.resolve();
  /** Dernière erreur de la partie sémantique (vide si la dernière recherche a réussi). Pour l'interface. */
  public lastError?: SemanticError;
  public lastSearch?: SemanticSearchReport;

  constructor(options: MARSemanticRagOptions) {
    this.embeddings = options.embeddings;
    this.storage = options.storage;
    this.hybrid = options.hybrid;
    this.store = options.store;
    this.chunkOpts = { size: options.chunkSize ?? CHUNK_SIZE, overlap: options.overlap ?? CHUNK_OVERLAP };
    this.topK = Math.max(1, options.topK ?? 40);
    // Validation immédiate des tailles (lève si incohérentes).
    chunkText('', this.chunkOpts);
  }

  /** Empreinte du moteur d'embeddings, lue une fois (une sonde réelle) puis gardée. Échec : non gardé, on réessaie. */
  public fingerprint(): Promise<EmbeddingFingerprint> {
    if (this.fp === undefined) {
      const attempt = this.embeddings.describe();
      this.fp = attempt;
      attempt.catch(() => {
        if (this.fp === attempt) this.fp = undefined;
      });
    }
    return this.fp;
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Ce qu'il reste à indexer pour un onglet. null si l'onglet n'a pas de chaîne. */
  private async plan(store: MARStore, tab: string, fp: EmbeddingFingerprint): Promise<Plan | null> {
    const head = store.verifiedHead(tab);
    if (!head) return null;
    const progress = await this.storage.getProgress(tab);
    if (progress === head.hash) return { head, fresh: [], reset: false };
    const stats = await this.storage.stats(tab, fp.fingerprint);
    if (stats.invalid) throw new MARVectorStoreError("l'index sémantique a été calculé avec un autre modèle : réindexation nécessaire", 'model-changed');
    const fresh: MARCheckpoint[] = [];
    let found = false;
    for (let cp: MARCheckpoint | undefined = head; cp; ) {
      if (progress !== null && cp.hash === progress) {
        found = true;
        break;
      }
      fresh.push(cp);
      const key = parentKeyOf(cp);
      cp = key === null ? undefined : store.lookup(key);
    }
    // Chaîne réécrite : l'historique indexé ne figure plus dans la chaîne actuelle, on repart de zéro.
    const reset = progress !== null && !found;
    if (reset) await this.storage.clear(tab);
    return { head, fresh: fresh.reverse(), reset };
  }

  private async applyPlan(store: MARStore, tab: string, plan: Plan, fp: EmbeddingFingerprint, result: IndexResult, progress?: (p: IndexProgress) => void, state?: { done: number; total: number }): Promise<void> {
    for (const cp of plan.fresh) {
      let raws: readonly string[] | undefined;
      try {
        raws = store.contentOf(cp.hash); // revérifie le lot contre sa racine de Merkle ; lève s'il est altéré
      } catch {
        raws = undefined;
      }
      if (raws === undefined) result.errors++;
      const pending: Pending[] = [];
      (raws ?? []).forEach((raw, index) => {
        let m: ReturnType<typeof parseSealedMessage>;
        try {
          m = parseSealedMessage(raw);
        } catch {
          result.skipped++;
          return;
        }
        const chunks = chunkText(m.content, this.chunkOpts).filter((c) => c.text.trim() !== '');
        if (chunks.length === 0) {
          result.skipped++;
          return;
        }
        const messageHash = sha256(m.content);
        for (const chunk of chunks) pending.push({ index, messageHash, chunk });
      });
      const now = new Date().toISOString();
      for (let i = 0; i < pending.length; i += EMBED_BATCH) {
        const slice = pending.slice(i, i + EMBED_BATCH);
        const vectors = await this.embeddings.embedBatch(slice.map((p) => p.chunk.text), 'passage');
        for (let j = 0; j < slice.length; j++) {
          const p = slice[j];
          const added = await this.storage.put(tab, {
            chunkHash: sha256(p.chunk.text),
            messageHash: p.messageHash,
            checkpointHash: cp.hash,
            index: p.index,
            offset: p.chunk.offset,
            length: p.chunk.length,
            vector: vectors[j],
            fingerprint: fp.fingerprint,
            indexedAt: now,
          });
          if (added) result.indexed++;
        }
      }
      if (state) {
        state.done++;
        progress?.({ done: state.done, total: state.total });
      }
    }
    await this.storage.setProgress(tab, plan.head.hash);
  }

  /** Indexe les lots nouveaux de l'onglet. Renvoie le nombre de chunks ajoutés. */
  public indexTab(store: MARStore, tab: string): Promise<number> {
    return this.serial(async () => {
      const fp = await this.fingerprint();
      const plan = await this.plan(store, tab, fp);
      if (!plan) return 0;
      const result: IndexResult = { indexed: 0, skipped: 0, errors: 0 };
      await this.applyPlan(store, tab, plan, fp, result);
      return result.indexed;
    });
  }

  /** Indexation complète (bouton « Indexer »). Progression par lot de messages ; un échec de moteur interrompt tout. */
  public indexAll(store: MARStore, tabs: readonly string[], progress?: (p: IndexProgress) => void): Promise<IndexResult> {
    return this.serial(async () => {
      const fp = await this.fingerprint();
      const plans: { tab: string; plan: Plan }[] = [];
      for (const tab of tabs) {
        const plan = await this.plan(store, tab, fp);
        if (plan) plans.push({ tab, plan });
      }
      const total = plans.reduce((n, p) => n + p.plan.fresh.length, 0);
      const result: IndexResult = { indexed: 0, skipped: 0, errors: 0 };
      const state = { done: 0, total };
      progress?.({ done: 0, total });
      for (const { tab, plan } of plans) await this.applyPlan(store, tab, plan, fp, result, progress, state);
      return result;
    });
  }

  /** Classement sémantique : un passage par message (son meilleur chunk), vérifié chunk par chunk. */
  private async semanticRanking(store: MARStore, tabs: readonly string[], query: string): Promise<{ ranked: Ranked[]; rejected: number }> {
    const fp = await this.fingerprint();
    await this.serial(async () => {
      for (const tab of tabs) {
        const plan = await this.plan(store, tab, fp);
        if (plan && (plan.fresh.length > 0 || plan.reset)) {
          await this.applyPlan(store, tab, plan, fp, { indexed: 0, skipped: 0, errors: 0 });
        }
      }
    });
    const vector = await this.embeddings.embed(query, 'query');
    const hits: VectorHit[] = [];
    for (const tab of tabs) {
      hits.push(...(await this.storage.search(tab, vector, { topK: this.topK, fingerprint: fp.fingerprint })));
    }
    hits.sort((a, b) => b.cosine - a.cosine);

    const ranked: Ranked[] = [];
    const seen = new Set<string>();
    const reads = new Map<string, readonly string[] | null>();
    let rejected = 0;
    for (const hit of hits) {
      if (ranked.length >= this.topK) break;
      const r = hit.record;
      const key = `${r.checkpointHash}:${r.index}`;
      if (seen.has(key)) continue;
      let raws = reads.get(r.checkpointHash);
      if (raws === undefined) {
        try {
          raws = store.contentOf(r.checkpointHash) ?? null;
        } catch {
          raws = null;
        }
        reads.set(r.checkpointHash, raws);
      }
      let message: { content: string; role: ContextToken['role'] } | undefined;
      try {
        const raw = raws?.[r.index];
        message = raw === undefined ? undefined : parseSealedMessage(raw);
      } catch {
        message = undefined;
      }
      const piece = message === undefined ? '' : message.content.slice(r.offset, r.offset + r.length);
      // Vérification MAR du chunk : le message doit avoir l'empreinte indexée, et l'extrait doit avoir la sienne.
      if (message === undefined || piece === '' || sha256(message.content) !== r.messageHash || sha256(piece) !== r.chunkHash) {
        rejected++;
        continue;
      }
      seen.add(key);
      ranked.push({
        key,
        cosine: hit.cosine,
        token: { text: piece, role: message.role, ref: { checkpointHash: r.checkpointHash, index: r.index }, span: { offset: r.offset, length: r.length }, scores: { cosine: hit.cosine } },
      });
    }
    return { ranked, rejected };
  }

  async search(query: string, maxTokens: number, context?: MARRagContext): Promise<ContextToken[]> {
    const store = context?.store ?? this.store;
    if (!store) return [];
    const tabs = context?.tabs ?? (context ? [context.tabId] : store.tabs());
    if (tabs.length === 0) return [];
    const bm25 = this.hybrid ? await this.hybrid.search(query, maxTokens, context) : [];

    let ranked: Ranked[] = [];
    let rejected = 0;
    let semantic = true;
    try {
      const r = await this.semanticRanking(store, tabs, query);
      ranked = r.ranked;
      rejected = r.rejected;
      this.lastError = undefined;
    } catch (err) {
      if (!this.hybrid) throw new MARRagError(`recherche sémantique : ${(err as Error).message}`);
      semantic = false;
      this.lastError = { code: errorCode(err), message: (err as Error).message };
    }

    // Fusion : en hybride, RRF sur les deux rangs ; en sémantique seul, le cosinus.
    const cands = new Map<string, { token: ContextToken; cosine?: number; semRank?: number; bm25Rank?: number }>();
    ranked.forEach((s, i) => cands.set(s.key, { token: s.token, cosine: s.cosine, semRank: i + 1 }));
    bm25.forEach((t, i) => {
      const key = t.ref ? `${t.ref.checkpointHash}:${t.ref.index}` : `text:${t.text}`;
      const c = cands.get(key);
      if (c) c.bm25Rank = i + 1;
      else cands.set(key, { token: t, bm25Rank: i + 1 });
    });
    const scored = [...cands.values()].map((c) => {
      const combined = this.hybrid
        ? (c.semRank ? 1 / (RRF_K + c.semRank) : 0) + (c.bm25Rank ? 1 / (RRF_K + c.bm25Rank) : 0)
        : c.cosine ?? 0;
      return { ...c, combined, scores: { ...(c.bm25Rank !== undefined ? { bm25Rank: c.bm25Rank } : {}), ...(c.cosine !== undefined ? { cosine: c.cosine } : {}), combined } };
    });
    scored.sort((a, b) => b.combined - a.combined || (b.cosine ?? -1) - (a.cosine ?? -1));

    const withScores = scored.map((c) => ({ ...c.token, scores: c.scores }));
    const selected = fitToBudget(withScores, maxTokens);
    const checked = verifyContextTokens(store, selected, { allowUnverified: false, allowedTabs: tabs });
    rejected += checked.rejected.length;
    const scoreOf = new Map(selected.map((t) => [`${t.ref?.checkpointHash}:${t.ref?.index}:${t.span?.offset ?? 'full'}`, t.scores] as const));
    const out: ContextToken[] = checked.accepted.map((a) => {
      const scores = scoreOf.get(`${a.ref?.checkpointHash}:${a.ref?.index}:${a.span?.offset ?? 'full'}`);
      return {
        text: a.text,
        role: a.role,
        ref: a.ref as MARRagRef,
        ...(a.span ? { span: a.span } : {}),
        ...(scores ? { scores } : {}),
      };
    });
    this.lastSearch = { at: new Date().toISOString(), semantic, hybrid: this.hybrid !== undefined, returned: out.length, rejected };
    return out;
  }

  /** État des index des onglets, relativement à l'empreinte courante (si connue). */
  public async status(tabs: readonly string[], current?: string): Promise<{ indexed: number; fingerprint: string | null; invalid: boolean; reason?: string }> {
    let indexed = 0;
    let invalid = false;
    let fingerprint: string | null = null;
    for (const tab of tabs) {
      const s = await this.storage.stats(tab, current);
      indexed += s.chunks;
      invalid = invalid || s.invalid;
      fingerprint = fingerprint ?? s.fingerprint;
    }
    return { indexed, fingerprint, invalid, ...(invalid ? { reason: 'model-changed' } : {}) };
  }

  /** Efface tous les index sémantiques (après un changement de modèle, par exemple). */
  public clear(): Promise<void> {
    return this.serial(() => this.storage.clearAll());
  }
}
