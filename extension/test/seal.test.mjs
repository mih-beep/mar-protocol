import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALLOWED_HOSTS, GENESIS, MAX_TEXT, appendExchange, canonical, exportFile, sha256Hex, validateExchange, verifyJournal } from '../lib/seal.mjs';
import { checkExport } from '../tools/verify-journal.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TOOL = path.join(HERE, '..', 'tools', 'verify-journal.mjs');
const ex = (n, extra = {}) => ({ host: 'claude.ai', user: `question ${n}`, assistant: `réponse ${n}`, observedAt: `2026-12-17T09:0${n}:00.000Z`, ...extra });

async function build(n) {
  let journal = [];
  for (let i = 1; i <= n; i++) journal = (await appendExchange(journal, ex(i))).journal;
  return journal;
}
const clone = (j) => JSON.parse(JSON.stringify(j));

test('sha256 : vecteur de test publié (« abc »)', async () => {
  assert.equal(await sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('canonical : indépendant de l\'ordre des clés, à tous les niveaux', () => {
  assert.equal(canonical({ b: 1, a: { d: [2, { z: 1, y: null }], c: 'é"' } }), canonical({ a: { c: 'é"', d: [2, { y: null, z: 1 }] }, b: 1 }));
  assert.equal(canonical({ b: 1, a: 2 }), '{"a":2,"b":1}');
});

test('chaîne : trois échanges scellés, vérification réussie, dernier hachage cohérent', async () => {
  const j = await build(3);
  const v = await verifyJournal(j);
  assert.deepEqual(v, { ok: true, count: 3, lastHash: j[2].hash });
  assert.equal(j[0].prev, GENESIS);
  assert.equal(j[1].prev, j[0].hash);
});

test('doublon : le même échange que le dernier ne crée pas d\'enregistrement', async () => {
  const j1 = await build(1);
  const again = await appendExchange(j1, ex(1));
  assert.equal(again.added, false);
  assert.equal(again.journal.length, 1);
  assert.equal(j1.length, 1, 'le tableau d\'entrée n\'est jamais modifié sur place');
});

test('altération : un texte modifié est détecté à son rang', async () => {
  const j = clone(await build(3));
  j[1].assistant = 'réponse falsifiée';
  assert.deepEqual(await verifyJournal(j), { ok: false, index: 1, reason: 'contenu modifié' });
});

test('altération : réordonner, supprimer ou insérer un enregistrement est détecté', async () => {
  const base = await build(3);
  const swapped = clone(base); [swapped[0], swapped[1]] = [swapped[1], swapped[0]];
  assert.equal((await verifyJournal(swapped)).ok, false);
  const removed = clone(base); removed.splice(1, 1);
  assert.equal((await verifyJournal(removed)).ok, false);
  const inserted = clone(base); inserted.splice(1, 0, clone(base[0]));
  assert.equal((await verifyJournal(inserted)).ok, false);
});

test('altération : un enregistrement forgé avec un lien valide mais un hachage faux est refusé', async () => {
  const j = clone(await build(2));
  const forged = { index: 2, host: 'claude.ai', user: 'x', assistant: 'y', observedAt: '2026-12-17T10:00:00.000Z', prev: j[1].hash, hash: 'f'.repeat(64) };
  assert.equal((await verifyJournal([...j, forged])).reason, 'contenu modifié');
});

test('limite connue : tronquer la fin n\'est PAS détecté par la chaîne seule (d\'où le nombre et le dernier hachage à conserver)', async () => {
  const j = await build(3);
  const truncated = j.slice(0, 2);
  assert.equal((await verifyJournal(truncated)).ok, true);
  const exp = exportFile(j, '2026-12-17T10:00:00.000Z');
  const hit = await checkExport(JSON.stringify({ ...exp, exchanges: truncated }), { count: 3, last: exp.lastHash });
  assert.equal(hit.ok, false, 'avec le nombre et le dernier hachage conservés, la troncature apparaît');
  assert.match(hit.message, /fin tronquée|dernier hachage/);
});

test('validation : site, types, taille, texte vide et horodatage sont refusés avec un message explicite', () => {
  assert.throws(() => validateExchange(ex(1, { host: 'exemple.com' })), /site non autorisé/);
  assert.throws(() => validateExchange(ex(1, { user: 42 })), /texte attendu/);
  assert.throws(() => validateExchange(ex(1, { assistant: 'a'.repeat(MAX_TEXT + 1) })), /trop long/);
  assert.throws(() => validateExchange(ex(1, { user: '   ' })), /échange vide/);
  assert.throws(() => validateExchange(ex(1, { observedAt: 'pas une date' })), /horodatage invalide/);
  assert.throws(() => validateExchange(null), /échange invalide/);
  assert.deepEqual(new Set(ALLOWED_HOSTS), new Set(['chatgpt.com', 'chat.openai.com', 'claude.ai', 'gemini.google.com']));
});

test('export : format, nombre et dernier hachage ; l\'outil valide le fichier et refuse une altération', async () => {
  const j = await build(2);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mar-obs-'));
  const good = path.join(dir, 'ok.json');
  fs.writeFileSync(good, JSON.stringify(exportFile(j, '2026-12-17T10:00:00.000Z')));
  const run = (file, extra = []) => {
    try { return { code: 0, out: execFileSync(process.execPath, [TOOL, file, ...extra], { encoding: 'utf8' }) }; }
    catch (err) { return { code: err.status, out: String(err.stdout) }; }
  };
  const ok = run(good, ['--count', '2', '--last', j[1].hash]);
  assert.equal(ok.code, 0, ok.out);
  assert.match(ok.out, /chaîne intacte/);

  const bad = JSON.parse(fs.readFileSync(good, 'utf8'));
  bad.exchanges[0].user = 'falsifié';
  const badPath = path.join(dir, 'bad.json');
  fs.writeFileSync(badPath, JSON.stringify(bad));
  const ko = run(badPath);
  assert.equal(ko.code, 1);
  assert.match(ko.out, /ALTÉRÉE à l'enregistrement 0/);

  const wrong = run(good, ['--count', '5']);
  assert.equal(wrong.code, 1);
  assert.match(wrong.out, /5 enregistrements attendus, 2 trouvés/);

  const usage = run(good, ['--count', 'deux']);
  assert.equal(usage.code, 2);
});
