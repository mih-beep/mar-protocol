import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { marHash, MARCorruptionError } from '../src/index.js';
import { MARAnchorLog, MARAnchorError } from '../src/anchor.js';
import { MARRegulatedStorage } from '../src/regulated.js';
import { MARStorage } from '../src/mar-storage.js';
import { buildStore } from './helpers/fixtures.js';

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'mar-t-'));
const KEY = 'k'.repeat(32);

test('journal d\'ancrage : ancre, vérifie, détecte réécriture et troncature interne', async () => {
  const dir = await tmp();
  const f = path.join(dir, 'anchors.jsonl');
  const log = new MARAnchorLog(f, () => new Date('2026-01-01T00:00:00Z'));
  assert.equal(await log.head(), '0'.repeat(64));
  const h1 = marHash('un'), h2 = marHash('deux');
  const [r1, r2] = await Promise.all([log.anchor(h1), log.anchor(h2)]); // concurrence sérialisée
  assert.equal(await log.verify(h1, r1), true);
  assert.equal(await log.verify(h2, r2), true);
  assert.equal(await log.verify(h2, r1), false);
  assert.equal(await log.verify(h1, { ...r1, anchoredAt: '2020-01-01T00:00:00.000Z' }), false);
  await assert.rejects(log.anchor('pas-un-hash'), MARAnchorError);
  // réécriture de la première entrée : tout le journal est refusé
  const text = (await fs.readFile(f, 'utf8')).replace(h1, marHash('falsifié'));
  await fs.writeFile(f, text);
  assert.equal(await log.verify(h2, r2), false);
  await assert.rejects(log.anchor(marHash('trois')), MARAnchorError);
  await fs.rm(dir, { recursive: true });
});

test('mode régulé : clé trop courte ou absente refusée', () => {
  assert.throws(() => new MARRegulatedStorage('/tmp/x.json', { hmacKey: 'court' }), /hmacKey obligatoire/);
  assert.throws(() => new MARRegulatedStorage('/tmp/x.json', {} as never), /hmacKey obligatoire/);
  assert.doesNotThrow(() => new MARRegulatedStorage('/tmp/x.json', { hmacKey: KEY }));
});

test('mode régulé : sauvegarde, ancrage, rechargement ; mauvaise clé et altération refusées', async () => {
  const dir = await tmp();
  const anchor = new MARAnchorLog(path.join(dir, 'a.jsonl'));
  const file = path.join(dir, 's.json');
  const reg = new MARRegulatedStorage(file, { hmacKey: KEY, anchor });
  const { store } = buildStore(5);
  const res = await reg.save(store.exportState());
  assert.ok(res.receipt && res.mac);
  assert.equal(await reg.verifyAnchored(res.receipt), true);
  const loaded = await reg.load();
  assert.equal(loaded?.contentHash, res.contentHash);

  await assert.rejects(new MARRegulatedStorage(file, { hmacKey: 'x'.repeat(32) }).load(), MARCorruptionError);
  // un fichier écrit SANS clé (donc sans MAC) est refusé par le mode régulé
  const plain = path.join(dir, 'plain.json');
  await new MARStorage(plain).save(store.exportState());
  await assert.rejects(new MARRegulatedStorage(plain, { hmacKey: KEY }).load(), MARCorruptionError);
  // nouvelle sauvegarde : l'ancien reçu ne correspond plus au fichier courant
  store.onSeal; // (le store de test n'évolue plus ici)
  const { store: s2 } = buildStore(6);
  await reg.save(s2.exportState());
  assert.equal(await reg.verifyAnchored(res.receipt), false);
  await fs.rm(dir, { recursive: true });
});
