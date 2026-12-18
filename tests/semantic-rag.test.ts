/**
 * RAG sémantique : découpage en passages, index vectoriel JSONL par onglet, recherche (sémantique seule ou hybride RRF),
 * repli visible en cas de panne, et vérification MAR de chaque passage.
 *
 * Le moteur d'embeddings est un faux « lexique » à 3 concepts : le test vérifie la chaîne complète (découpage, index,
 * classement, vérification), pas la qualité d'un vrai modèle. Ce dernier point se teste à la main, avec Ollama installé.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { MARContentStore, MAROllama } from '../src/index.js';
import { MAREmbeddingsError, type EmbeddingFingerprint, type EmbeddingRole, type MAREmbeddings } from '../src/embeddings.js';
import { MARVectorStore, type VectorChunkRecord } from '../src/vector-store.js';
import { MARSemanticRag, chunkText } from '../src/rag-semantic.js';
import { verifyContextTokens, type MAR_RAG_Interface } from '../src/rag.js';
import { removeTree } from '../src/portable.js';

// --- faux moteur : trois concepts (argent, cuisine, secret) -------------------------------------------------------------

const CONCEPTS = [
  ['budget', 'financement', 'subvention', 'argent'],
  ['cuisine', 'polenta', 'four', 'recette'],
  ['code', 'coffre', 'secret'],
];
function concept(text: string): number[] {
  const words = text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').split(/[^a-z]+/);
  return CONCEPTS.map((group) => words.filter((w) => group.includes(w)).length);
}

class LexEmbeddings implements MAREmbeddings {
  public readonly backend = 'ollama' as const;
  public readonly model = 'lex-test';
  constructor(private readonly fp = 'lex-test:3') {}
  async describe(): Promise<EmbeddingFingerprint> {
    return { fingerprint: this.fp, backend: 'ollama', model: 'lex-test', dimensions: 3 };
  }
  async embed(text: string, _role?: EmbeddingRole): Promise<number[]> { return concept(text); }
  async embedBatch(texts: readonly string[], _role?: EmbeddingRole): Promise<number[][]> { return texts.map(concept); }
}

/** Moteur injoignable : toute demande échoue comme le ferait un Ollama arrêté. */
class BrokenEmbeddings extends LexEmbeddings {
  private fail(): never { throw new MAREmbeddingsError('serveur injoignable', 'unreachable', { url: 'http://127.0.0.1:1' }); }
  async describe(): Promise<EmbeddingFingerprint> { return this.fail(); }
  async embed(): Promise<number[]> { return this.fail(); }
  async embedBatch(): Promise<number[][]> { return this.fail(); }
}

// --- découpage ----------------------------------------------------------------------------------------------------------

test('découpage : tranches exactes, recouvrement, texte entièrement couvert', () => {
  const text = Array.from({ length: 120 }, (_, i) => `Phrase numéro ${i} du document.`).join('\n\n');
  const chunks = chunkText(text, { size: 400, overlap: 40 });
  assert.ok(chunks.length > 1);
  for (const c of chunks) assert.equal(c.text, text.slice(c.offset, c.offset + c.length));
  assert.equal(chunks[0].offset, 0);
  const last = chunks[chunks.length - 1];
  assert.equal(last.offset + last.length, text.length);
  for (let i = 1; i < chunks.length; i++) {
    assert.ok(chunks[i].offset < chunks[i - 1].offset + chunks[i - 1].length, 'les passages se recouvrent');
  }
});

test('découpage : jamais au milieu d’une paire de substitution (emoji)', () => {
  for (const c of chunkText('😀'.repeat(900), { size: 200, overlap: 20 })) {
    assert.doesNotMatch(c.text, /^[\uDC00-\uDFFF]/, 'commence par une moitié de paire');
    assert.doesNotMatch(c.text, /[\uD800-\uDBFF]$/, 'finit par une moitié de paire');
  }
});

test('découpage : texte vide donne aucun passage ; options invalides refusées', () => {
  assert.deepEqual(chunkText(''), []);
  assert.throws(() => chunkText('abc', { size: 100 }));
  assert.throws(() => chunkText('abc', { size: 300, overlap: 200 }));
});

// --- index vectoriel ----------------------------------------------------------------------------------------------------

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mar-sem-'));
const rec = (over: Partial<VectorChunkRecord>): VectorChunkRecord => ({
  chunkHash: 'c1', messageHash: 'm1', checkpointHash: 'k1', index: 0, offset: 0, length: 5,
  vector: [1, 0, 0], fingerprint: 'lex-test:3', indexedAt: '2026-12-18T00:00:00.000Z', ...over,
});

test('index vectoriel : un JSONL par onglet, dédoublonnage, classement par cosinus, persistance', async () => {
  const dir = tmp();
  try {
    const vs = new MARVectorStore({ dir });
    assert.equal(await vs.put('onglet', rec({ chunkHash: 'a', checkpointHash: 'k1', vector: [1, 0, 0] })), true);
    assert.equal(await vs.put('onglet', rec({ chunkHash: 'a', checkpointHash: 'k1', vector: [1, 0, 0] })), false, 'doublon refusé');
    await vs.put('onglet', rec({ chunkHash: 'b', checkpointHash: 'k2', vector: [0, 1, 0] }));
    const file = path.join(dir, createHash('sha256').update('onglet').digest('hex').slice(0, 32), 'index.jsonl');
    assert.ok(fs.existsSync(file), 'un fichier index.jsonl par onglet');
    const hits = await vs.search('onglet', [1, 0, 0], { topK: 2, fingerprint: 'lex-test:3' });
    assert.equal(hits[0].record.checkpointHash, 'k1');
    assert.ok(Math.abs(hits[0].cosine - 1) < 1e-9);
    assert.equal((await new MARVectorStore({ dir }).stats('onglet')).chunks, 2, 'relu depuis le disque');
  } finally {
    removeTree(dir);
  }
});

test('index vectoriel : autre empreinte → model-changed ; ligne abîmée ignorée et comptée', async () => {
  const dir = tmp();
  try {
    const vs = new MARVectorStore({ dir });
    await vs.put('onglet', rec({}));
    const file = path.join(dir, createHash('sha256').update('onglet').digest('hex').slice(0, 32), 'index.jsonl');
    fs.appendFileSync(file, 'ligne cassée\n');
    const reloaded = new MARVectorStore({ dir });
    const stats = await reloaded.stats('onglet');
    assert.equal(stats.corruptLines, 1);
    assert.equal(stats.chunks, 1, 'la bonne ligne reste utilisable');
    await assert.rejects(reloaded.search('onglet', [1, 0, 0], { topK: 1, fingerprint: 'autre:3' }), (e: unknown) =>
      e instanceof Error && 'code' in e && (e as { code: string }).code === 'model-changed');
    assert.equal((await reloaded.stats('onglet', 'autre:3')).invalid, true);
    assert.equal((await reloaded.stats('onglet', 'lex-test:3')).invalid, false);
  } finally {
    removeTree(dir);
  }
});

test('index vectoriel : progression mémorisée ; effacement d’un onglet', async () => {
  const dir = tmp();
  try {
    const vs = new MARVectorStore({ dir });
    await vs.put('onglet', rec({}));
    await vs.setProgress('onglet', 'tete-1');
    assert.equal(await vs.getProgress('onglet'), 'tete-1');
    await vs.clear('onglet');
    assert.equal((await vs.stats('onglet')).chunks, 0);
  } finally {
    removeTree(dir);
  }
});

// --- recherche sémantique et hybride, sur un vrai store scellé -----------------------------------------------------

const noRag: MAR_RAG_Interface = { search: async () => [] };
const fetchOk = (async () => new Response(JSON.stringify({ message: { content: 'ok' } }), { status: 200 })) as unknown as typeof fetch;

/** Un store avec trois messages scellés par MAROllama (le chemin réel de la mémoire). */
async function corpus(): Promise<MARContentStore> {
  const store = new MARContentStore();
  const mar = new MAROllama({ model: 'm', store, rag: noRag, windowSize: 4000, fetch: fetchOk, onWarning: () => {}, recentMessages: 2 });
  for (const m of ['Le financement annuel du club est validé.', 'Pour la polenta, le four doit cuire lentement.', 'Le code du coffre est 4242.']) {
    await mar.chat('t', m);
  }
  return store;
}

test('RAG sémantique : indexation incrémentale ; « budget » retrouve « financement annuel » sans mot commun', async () => {
  const dir = tmp();
  try {
    const store = await corpus();
    const rag = new MARSemanticRag({ embeddings: new LexEmbeddings(), storage: new MARVectorStore({ dir }), store });
    const first = await rag.indexAll(store, store.tabs());
    assert.ok(first.indexed >= 3);
    assert.equal(first.errors, 0);
    assert.equal((await rag.indexAll(store, store.tabs())).indexed, 0, 'rien à réindexer la fois suivante');
    const out = await rag.search('budget', 4000);
    assert.match(out[0].text, /financement annuel/);
    assert.ok(out[0].span, 'passage avec son extrait');
    assert.equal(rag.lastSearch?.semantic, true);
    assert.equal(rag.lastSearch?.rejected, 0);
  } finally {
    removeTree(dir);
  }
});

test('RAG hybride : Ollama en panne → résultats par mots servis, repli signalé (jamais silencieux)', async () => {
  const dir = tmp();
  try {
    const store = await corpus();
    const storage = new MARVectorStore({ dir });
    const good = new MARSemanticRag({ embeddings: new LexEmbeddings(), storage, store });
    await good.indexAll(store, store.tabs());
    const words = await good.search('coffre', 4000);
    const hybrid = new MARSemanticRag({ embeddings: new BrokenEmbeddings(), storage, store, hybrid: { search: async () => words } });
    const out = await hybrid.search('coffre', 4000);
    assert.ok(out.length > 0, 'les résultats par mots restent servis');
    assert.equal(hybrid.lastError?.code, 'unreachable');
    assert.equal(hybrid.lastSearch?.semantic, false);
  } finally {
    removeTree(dir);
  }
});

test('RAG sémantique seul : Ollama en panne → erreur explicite, pas de résultat inventé', async () => {
  const dir = tmp();
  try {
    const store = await corpus();
    const alone = new MARSemanticRag({ embeddings: new BrokenEmbeddings(), storage: new MARVectorStore({ dir }), store });
    await assert.rejects(alone.search('coffre', 4000), /recherche sémantique/);
  } finally {
    removeTree(dir);
  }
});

test('RAG sémantique : changement de modèle → index marqué invalide, jamais mélangé', async () => {
  const dir = tmp();
  try {
    const store = await corpus();
    const storage = new MARVectorStore({ dir });
    const good = new MARSemanticRag({ embeddings: new LexEmbeddings(), storage, store });
    await good.indexAll(store, store.tabs());
    const tabs = store.tabs();
    assert.equal((await good.status(tabs, 'lex-test:3')).invalid, false);
    const changed = await good.status(tabs, 'autre-modele:3');
    assert.equal(changed.invalid, true);
    assert.equal(changed.reason, 'model-changed');
    const other = new MARSemanticRag({ embeddings: new LexEmbeddings('autre-modele:3'), storage, store });
    await assert.rejects(other.search('budget', 4000), /recherche sémantique/);
  } finally {
    removeTree(dir);
  }
});

test('RAG sémantique : un passage falsifié dans l’index n’est jamais présenté', async () => {
  const dir = tmp();
  const dirForged = tmp();
  try {
    const store = await corpus();
    const storage = new MARVectorStore({ dir });
    const rag = new MARSemanticRag({ embeddings: new LexEmbeddings(), storage, store });
    await rag.indexAll(store, store.tabs());
    const [real] = await rag.search('budget', 4000);
    assert.ok(real.ref, 'le passage réel est référencé');
    // Enregistrement falsifié : empreintes qui ne correspondent à aucun contenu du message.
    const forged = rec({
      chunkHash: 'falsifie', messageHash: 'falsifie',
      checkpointHash: real.ref.checkpointHash, index: real.ref.index, offset: 7, length: 12, vector: [1, 0, 0],
    });

    const opts = { allowUnverified: false, allowedTabs: store.tabs() };
    const isForged = (t: { span?: { offset: number; length: number } }) => t.span?.offset === 7 && t.span?.length === 12;

    // Index contenant le faux : la recherche indexe les messages manquants, puis refuse le faux passage (même message).
    const alone = new MARVectorStore({ dir: dirForged });
    await alone.put('t', forged);
    const onlyForged = new MARSemanticRag({ embeddings: new LexEmbeddings(), storage: alone, store });
    const sole = await onlyForged.search('budget', 4000);
    assert.ok((onlyForged.lastSearch?.rejected ?? 0) >= 1, 'le faux passage est compté comme rejeté');
    assert.ok(!sole.some(isForged), 'le faux extrait n’est jamais présenté');
    assert.equal(verifyContextTokens(store, sole, opts).rejected.length, 0, 'tout ce qui est présenté est vérifié');

    // Mêlé aux passages authentiques : le passage authentique reste en tête, et rien de non vérifié ne sort.
    await storage.put('t', forged);
    const out = await rag.search('budget', 4000);
    assert.match(out[0].text, /financement annuel/, 'le passage authentique reste en tête');
    assert.ok(!out.some(isForged), 'le faux extrait n’est pas présenté');
    assert.equal(verifyContextTokens(store, out, opts).rejected.length, 0, 'rien de non vérifié n’est présenté');
  } finally {
    removeTree(dir);
    removeTree(dirForged);
  }
});

test('vérification MAR : un extrait modifié est refusé ; un extrait sans référence aussi', async () => {
  const dir = tmp();
  try {
    const store = await corpus();
    const rag = new MARSemanticRag({ embeddings: new LexEmbeddings(), storage: new MARVectorStore({ dir }), store });
    await rag.indexAll(store, store.tabs());
    const [tok] = await rag.search('budget', 4000);
    const opts = { allowUnverified: false, allowedTabs: store.tabs() };
    assert.equal(verifyContextTokens(store, [tok], opts).accepted.length, 1, 'passage authentique accepté');
    assert.equal(verifyContextTokens(store, [{ ...tok, text: tok.text + 'X' }], opts).accepted.length, 0, 'texte modifié refusé');
    assert.equal(verifyContextTokens(store, [{ text: tok.text, span: tok.span }], opts).accepted.length, 0, 'sans référence : refusé');
  } finally {
    removeTree(dir);
  }
});
