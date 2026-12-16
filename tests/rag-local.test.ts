import { removeTree } from '../src/portable.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { MARLocalRag, MARDocumentIngester, MARContentStore, MARDiskStore, MAROllama, sealedItems } from '../src/index.js';

const hasSqlite = typeof (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule === 'function' &&
  (() => { try { return Boolean((process as unknown as { getBuiltinModule: (id: string) => unknown }).getBuiltinModule('node:sqlite')); } catch { return false; } })();
const opts = { skip: hasSqlite ? false : 'node:sqlite indisponible (Node < 22.5)' };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mar-rag-'));
const fetchOk = ((sent: { role: string; content: string }[][]) => (async (_u: unknown, init: RequestInit) => {
  sent.push(JSON.parse(String(init.body)).messages);
  return new Response(JSON.stringify({ message: { content: 'ok' } }), { status: 200 });
}) as unknown as typeof fetch);

test('RAG local : zéro configuration, indexe seul le texte scellé et classe par BM25', opts, async () => {
  let rag: MARLocalRag | undefined;
  let dir: string | undefined;
  try {
    const sent: { role: string; content: string }[][] = [];
    const store = new MARContentStore();
    rag = new MARLocalRag();
    const mar = new MAROllama({ model: 'm', store, rag, windowSize: 4000, fetch: fetchOk(sent), onWarning: () => {}, recentMessages: 2 });
    await mar.chat('t', 'Le code du coffre-fort est 4242.');
    await mar.chat('t', 'Parlons cuisine : la polenta cuit lentement.');
    await mar.chat('t', 'Et le vin ?');
    await mar.chat('t', 'Rappelle-moi le code du COFFRE');
    const ctx = sent[3].map((m) => m.content).join('\n');
    assert.match(ctx, /code du coffre-fort est 4242/);
    assert.equal(rag.stats().sessions, 1);
    rag.close();
  } finally {
    rag?.close();
    if (dir !== undefined) removeTree(dir);
  }
});
test('RAG local : indexation incrémentale, accents, opérateurs FTS inoffensifs', opts, async () => {
  let rag: MARLocalRag | undefined;
  let dir: string | undefined;
  try {
    const store = new MARContentStore();
    const ing = new MARDocumentIngester({ store, library: 'lib-a', chunksPerCheckpoint: 2 });
    ing.ingestText('a.txt', 'Le délai de prescription est de cinq ans.\n\nL\'été est chaud.\n\nUn garçon lit un livre.');
    rag = new MARLocalRag({ store });
    const ctx = { tabId: 'lib-a', store, tabs: ['lib-a'] };
    const hit = await rag.search('DELAI prescription', 1000, ctx);
    assert.equal(hit.length, 1); assert.match(hit[0].text, /prescription/);
    assert.equal(rag.lastSyncIndexed, 1); // un seul passage (les paragraphes tiennent dans un passage)
    assert.equal((await rag.search('garcon', 1000, ctx)).length, 1); // sans accent
    assert.equal(rag.lastSyncIndexed, 0, 'rien de nouveau : rien de réindexé');
    ing.ingestText('b.txt', 'Le tribunal compétent est celui du domicile.');
    assert.equal((await rag.search('tribunal', 1000, ctx)).length, 1);
    assert.equal(rag.lastSyncIndexed, 1, 'seul le nouveau document est indexé');
    // syntaxe FTS5 hostile dans la question : traitée comme des mots
    for (const q of ['" OR 1=1 --', 'prescription AND NOT (', 'NEAR(a b) *', 'col:val', '"', '']) await assert.doesNotReject(rag.search(q, 1000, ctx));
    // budget : rien ne dépasse
    assert.deepEqual(await rag.search('prescription tribunal', 1, ctx), []);
    rag.close();
  } finally {
    rag?.close();
    if (dir !== undefined) removeTree(dir);
  }
});
test('RAG local : isolation par onglet, index persistant, réindexation si la chaîne a changé', opts, async () => {
  let rag: MARLocalRag | undefined;
  let dir: string | undefined;
  try {
    dir = tmp();
    const store = new MARDiskStore({ dir: path.join(dir, 'mar'), durable: false });
    new MARDocumentIngester({ store, library: 'lib-med' }).ingestText('m.txt', 'Allergie à la pénicilline documentée.');
    new MARDocumentIngester({ store, library: 'lib-jur' }).ingestText('j.txt', 'Prescription quinquennale en matière civile.');
    const file = path.join(dir, 'index.sqlite');
    rag = new MARLocalRag({ path: file, store });
    assert.equal((await rag.search('pénicilline prescription', 1000, { tabId: 'x', store, tabs: ['lib-med'] })).length, 1);
    assert.equal((await rag.search('pénicilline prescription', 1000, { tabId: 'x', store, tabs: ['lib-jur'] })).length, 1);
    assert.equal((await rag.search('pénicilline prescription', 1000, { tabId: 'x', store, tabs: [] })).length, 0);
    rag.close();

    rag = new MARLocalRag({ path: file, store }); // index rouvert : rien à réindexer
    await rag.search('pénicilline', 1000, { tabId: 'x', store, tabs: ['lib-med'] });
    assert.equal(rag.lastSyncIndexed, 0);
    rag.close();

    // un autre store a la même session avec un autre contenu : l'ancien index de cette session est écarté
    const other = new MARContentStore();
    new MARDocumentIngester({ store: other, library: 'lib-med' }).ingestText('autre.txt', 'Tout autre texte sans rapport.');
    rag = new MARLocalRag({ path: file, store: other });
    assert.deepEqual(await rag.search('pénicilline', 1000, { tabId: 'x', store: other, tabs: ['lib-med'] }), []);
    assert.equal((await rag.search('autre', 1000, { tabId: 'x', store: other, tabs: ['lib-med'] })).length, 1);
    // les références renvoyées sont celles du contenu scellé
    const hit = (await rag.search('autre', 1000, { tabId: 'x', store: other, tabs: ['lib-med'] }))[0];
    assert.deepEqual(hit.ref, sealedItems(other, 'lib-med')[0].ref);
    rag.close();
    removeTree(dir);
  } finally {
    rag?.close();
    if (dir !== undefined) removeTree(dir);
  }
});
test('RAG local : un index altéré ne peut pas faire passer un faux passage', opts, async () => {
  let rag: MARLocalRag | undefined;
  let dir: string | undefined;
  try {
    const store = new MARContentStore();
    new MARDocumentIngester({ store, library: 'lib-a' }).ingestText('a.txt', 'Le montant dû est de 100 euros.');
    rag = new MARLocalRag({ store });
    await rag.search('montant', 1000, { tabId: 'lib-a', store, tabs: ['lib-a'] });
    (rag as unknown as { db: { exec(s: string): void } }).db.exec("UPDATE passages SET text = 'Le montant dû est de 1 euro.'");
    const mar = new MAROllama({ model: 'm', store, rag, libraries: ['lib-a'], onWarning: () => {}, fetch: fetchOk([]) });
    const turn = await mar.chat('chat', 'quel montant ?');
    assert.equal(turn.rag?.verified, 0);
    assert.match(turn.rag?.rejected[0].reason ?? '', /texte différent/);
    rag.close();
  } finally {
    rag?.close();
    if (dir !== undefined) removeTree(dir);
  }
});
test('RAG local : 50 pages ingérées sur disque, passage retrouvé vite', opts, async () => {
  let rag: MARLocalRag | undefined;
  let dir: string | undefined;
  try {
    dir = tmp();
    const store = new MARDiskStore({ dir: path.join(dir, 'mar'), durable: false });
    const pages = Array.from({ length: 50 }, (_, p) => Array.from({ length: 6 }, (_, i) => `Page ${p + 1} paragraphe ${i} : le comité consigne ses décisions dans le registre.`.repeat(4)).join('\n\n') + (p === 36 ? '\n\nLa clause de résiliation anticipée exige un préavis de quatre-vingt-dix jours.' : ''));
    new MARDocumentIngester({ store, library: 'lib-c' }).ingestText('contrat.txt', pages.join('\n\n'));
    rag = new MARLocalRag({ store });
    const t0 = performance.now();
    const hits = await rag.search('préavis résiliation anticipée', 600, { tabId: 'x', store, tabs: ['lib-c'] });
    assert.match(hits[0].text, /quatre-vingt-dix jours/);
    const second = performance.now();
    await rag.search('préavis résiliation anticipée', 600, { tabId: 'x', store, tabs: ['lib-c'] });
    assert.ok(performance.now() - second < 200, 'la recherche suivante n\'a plus rien à indexer');
    assert.ok(performance.now() - t0 < 10_000);
    rag.close();
    removeTree(dir);
  } finally {
    rag?.close();
    if (dir !== undefined) removeTree(dir);
  }
});
