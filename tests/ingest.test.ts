import { removeTree } from '../src/portable.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { MARDocumentIngester, MARContentStore, MARDiskStore, MAROllama, marChunkText, marExtractPdfText, sealedItems, verifyContextTokens, MARIngestError, type MAR_RAG_Interface } from '../src/index.js';
import { ExampleKeywordRag } from '../plugins/example-rag.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mar-ing-'));
const tokens = (s: string) => Math.ceil(Buffer.byteLength(s, 'utf8') / 4);

/** Texte de ~50 pages (3 000 caractères par page) avec une phrase repère cachée à la page 37. */
function fiftyPages(): string {
  const pages: string[] = [];
  for (let p = 1; p <= 50; p++) {
    const paras: string[] = [];
    for (let i = 0; i < 6; i++) paras.push(`Page ${p}, paragraphe ${i} : le comité examine les dossiers courants et consigne ses décisions dans le registre général.`.repeat(4));
    if (p === 37) paras.push("La clause de résiliation anticipée exige un préavis de quatre-vingt-dix jours notifié par lettre recommandée.");
    pages.push(paras.join('\n\n'));
  }
  return pages.join('\n\n');
}

function pdf(content: string, filter?: 'flate'): Buffer {
  const body = filter === 'flate' ? zlib.deflateSync(Buffer.from(content, 'latin1')) : Buffer.from(content, 'latin1');
  const dict = `<< ${filter === 'flate' ? '/Filter /FlateDecode ' : ''}/Length ${body.length} >>`;
  return Buffer.concat([Buffer.from('%PDF-1.4\n1 0 obj\n' + dict + '\nstream\n', 'latin1'), body, Buffer.from('\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1')]);
}

test('découpage : bornes respectées, aucun texte perdu, coupes sur les paragraphes puis les phrases', () => {
  const text = fiftyPages();
  const chunks = marChunkText(text, 300);
  assert.ok(chunks.length > 50);
  for (const c of chunks) assert.ok(tokens(c) <= 300, `passage trop gros : ${tokens(c)}`);
  const squash = (s: string) => s.replace(/\s+/g, '');
  assert.equal(squash(chunks.join('')), squash(text)); // rien de perdu, rien de dupliqué
  // un « mot » géant sans espace est coupé dur sans casser une paire de substitution
  const giant = '😀'.repeat(2000);
  const hard = marChunkText(giant, 64);
  assert.ok(hard.length > 1); assert.equal(hard.join(''), giant); assert.ok(hard.every((c) => tokens(c) <= 64));
  assert.deepEqual(marChunkText('   \n\n  ', 300), []);
  assert.throws(() => marChunkText('x', 3), MARIngestError);
});

test('PDF : texte brut, Flate et accents WinAnsi ; erreurs claires sinon', () => {
  const stream = 'BT /F1 12 Tf 72 720 Td (Bonjour \\(monde\\)) Tj 0 -14 Td [(Le d) -20 (\\351lai de pr) 10 (escription)] TJ ET';
  assert.equal(marExtractPdfText(pdf(stream)), 'Bonjour (monde)\nLe délai de prescription');
  assert.equal(marExtractPdfText(pdf(stream, 'flate')), 'Bonjour (monde)\nLe délai de prescription');
  assert.match(marExtractPdfText(pdf('BT (\\234uvre) Tj ET')), /œuvre/);
  assert.throws(() => marExtractPdfText(Buffer.from('pas un pdf')), MARIngestError);
  assert.throws(() => marExtractPdfText(pdf('BT <0048004500> Tj ET')), /aucun texte extractible/); // polices CID : refusé, pas de bruit
  assert.throws(() => marExtractPdfText(Buffer.concat([pdf(stream), Buffer.from('/Encrypt')])), /chiffré/);
});

test('ingestion : 50 pages scellées en lots vérifiables, empreinte du fichier, idempotence', async () => {
  const dir = tmp();
  const file = path.join(dir, 'contrat.txt');
  fs.writeFileSync(file, fiftyPages());
  const store = new MARContentStore();
  const ing = new MARDocumentIngester({ store, library: 'lib-contrats', chunksPerCheckpoint: 16 });
  const r = await ing.ingestFile(file);
  assert.equal(r.skipped, false); assert.equal(r.kind, 'txt');
  assert.ok(r.chunks > 50); assert.equal(r.checkpoints, Math.ceil(r.chunks / 16));
  const items = sealedItems(store, 'lib-contrats');
  assert.equal(items.length, r.chunks);
  assert.ok(items.every((i) => i.role === 'document' && i.source!.sha256 === r.sha256 && i.source!.name === 'contrat.txt'));
  assert.ok(items.some((i) => i.text.includes('préavis de quatre-vingt-dix jours')));
  assert.equal(store.fullHistory('lib-contrats').length, r.chunks);

  const again = await ing.ingestFile(file); // même fichier : rien n'est réécrit
  assert.equal(again.skipped, true); assert.equal(store.headOf('lib-contrats')!.depth, r.checkpoints - 1);
  fs.writeFileSync(file, fiftyPages() + '\n\nAvenant.'); // fichier modifié : nouvelle empreinte, ingéré
  const changed = await ing.ingestFile(file);
  assert.equal(changed.skipped, false); assert.notEqual(changed.sha256, r.sha256);
  assert.equal((await ing.ingestFile(file, { force: true })).skipped, false);

  await assert.rejects(ing.ingestFile(path.join(dir, 'x.exe')), MARIngestError);
  fs.writeFileSync(path.join(dir, 'vide.txt'), '  \n\n ');
  await assert.rejects(ing.ingestFile(path.join(dir, 'vide.txt')), /vide/);
  assert.throws(() => new MARDocumentIngester({ store, library: '../etc' }), MARIngestError);
  removeTree(dir);
});

test('ingestion + RAG : un passage du fichier est retrouvé, vérifié, et envoyé au modèle comme source', async () => {
  const dir = tmp();
  const file = path.join(dir, 'contrat.md');
  fs.writeFileSync(file, fiftyPages());
  const store = new MARDiskStore({ dir: path.join(dir, 'mar'), durable: false });
  const sent: { role: string; content: string }[][] = [];
  const fetchOk = (async (_u: unknown, init: RequestInit) => { sent.push(JSON.parse(String(init.body)).messages); return new Response(JSON.stringify({ message: { content: 'ok' } }), { status: 200 }); }) as unknown as typeof fetch;
  const mar = new MAROllama({ model: 'm', store, rag: new ExampleKeywordRag(), windowSize: 2000, fetch: fetchOk, onWarning: () => {} });
  const r = await mar.ingestFile(file, { library: 'lib-contrats' });
  assert.equal((await mar.chat('juriste', 'Quel préavis pour la résiliation anticipée ?')).rag?.rejected.length, 0);
  const ctx = sent[0].map((m) => m.content).join('\n');
  assert.match(ctx, /Extrait du document « contrat\.md »/);
  assert.match(ctx, /quatre-vingt-dix jours/);
  assert.ok(sent[0].reduce((n, m) => n + tokens(m.content), 0) <= 2000 + 100);
  assert.ok(r.chunks > 50);
  // après redémarrage, le document est toujours là, sur disque
  const reopened = new MARDiskStore({ dir: path.join(dir, 'mar') });
  assert.equal(reopened.fullHistory('lib-contrats').length, r.chunks);
  removeTree(dir);
});

test('isolation : un agent ne peut citer ni la conversation d\'un autre, ni une bibliothèque non déclarée', async () => {
  const store = new MARContentStore();
  const sent: { role: string; content: string }[][] = [];
  const fetchOk = (async (_u: unknown, init: RequestInit) => { sent.push(JSON.parse(String(init.body)).messages); return new Response(JSON.stringify({ message: { content: 'ok' } }), { status: 200 }); }) as unknown as typeof fetch;
  const ing = new MARDocumentIngester({ store, library: 'lib-medical' });
  ing.ingestText('protocole.txt', 'La pénicilline est contre-indiquée en cas d\'allergie documentée.');
  new MARDocumentIngester({ store, library: 'lib-droit' }).ingestText('code.txt', 'Le délai de prescription civile est de cinq ans.');

  const medecin = new MAROllama({ model: 'm', store, fetch: fetchOk, rag: new ExampleKeywordRag(), libraries: ['lib-medical'], windowSize: 4000, onWarning: () => {} });
  const avocat = new MAROllama({ model: 'm', store, fetch: fetchOk, rag: new ExampleKeywordRag(), libraries: ['lib-droit'], windowSize: 1000, onWarning: () => {} });
  await medecin.chat('dr-a', 'Patient allergique à la pénicilline : que dit le protocole ?');
  await avocat.chat('me-b', 'Quel est le délai de prescription ?');
  const [toMedecin, toAvocat] = sent.map((m) => m.map((x) => x.content).join('\n'));
  assert.match(toMedecin, /pénicilline est contre-indiquée/); assert.doesNotMatch(toMedecin, /prescription civile/);
  assert.match(toAvocat, /prescription civile/); assert.doesNotMatch(toAvocat, /pénicilline est contre-indiquée/);

  // un RAG malveillant qui cite l'autre bibliothèque ou la conversation de l'autre agent est refusé par MAR
  const med = sealedItems(store, 'lib-medical')[0];
  const conv = sealedItems(store, 'dr-a')[0];
  const greedy: MAR_RAG_Interface = { async search() { return [med, conv].map((i) => ({ text: i.text, role: i.role, ref: i.ref })); } };
  const spy = new MAROllama({ model: 'm', store, fetch: fetchOk, rag: greedy, libraries: ['lib-droit'], onWarning: () => {} });
  const turn = await spy.chat('me-b', 'tout ce que tu as');
  assert.equal(turn.rag?.verified, 0);
  assert.deepEqual(turn.rag?.rejected.map((r) => r.reason), ['session non autorisée pour cet agent', 'session non autorisée pour cet agent']);
  const direct = verifyContextTokens(store, [{ text: med.text, ref: med.ref }], { allowedTabs: ['me-b'] });
  assert.equal(direct.accepted.length, 0);
});
