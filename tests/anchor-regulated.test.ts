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

test('mode régulé : l\'état est figé à l\'appel de save(), pas à la fin de la file', async () => {
  const dir = await tmp();
  const file = path.join(dir, 's.json');
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let calls = 0;
  // ancre lente : la première sauvegarde reste en cours tant que `release` n'est pas appelé
  const slow = {
    provider: 'lent',
    async anchor(hash: string) {
      if (calls++ === 0) await gate;
      return { hash, anchoredAt: new Date().toISOString(), provider: 'lent', proof: hash };
    },
    async verify() { return true; }
  };
  const reg = new MARRegulatedStorage(file, { hmacKey: KEY, anchor: slow });
  const { store: first } = buildStore(3);
  const { store: second } = buildStore(5);

  const p1 = reg.save(first.exportState()); // bloquée dans l'ancre
  const state = second.exportState(); // en file derrière p1
  const expected = JSON.parse(JSON.stringify(state)) as typeof state;
  const p2 = reg.save(state);

  // l'appelant modifie son objet pendant l'attente
  for (const h of Object.keys(state.patches)) state.patches[h][0] = 'MODIFIÉ APRÈS save()';
  (state as { pointers: Record<string, string> }).pointers = {};
  (state as { headHash: string | null }).headHash = 'f'.repeat(64);

  release();
  await p1;
  await p2;
  const loaded = await reg.load();
  assert.deepEqual(loaded?.patches, expected.patches);
  assert.deepEqual(loaded?.pointers, expected.pointers);
  assert.equal(loaded?.headHash, expected.headHash);
  await fs.rm(dir, { recursive: true });
});

test('mode régulé : un état non sérialisable est refusé immédiatement', async () => {
  const dir = await tmp();
  const reg = new MARRegulatedStorage(path.join(dir, 's.json'), { hmacKey: KEY });
  const { store } = buildStore(2);
  const bad = store.exportState() as unknown as { patches: Record<string, unknown> };
  bad.patches.cycle = bad; // référence circulaire
  await assert.rejects(reg.save(bad as never));
  await fs.rm(dir, { recursive: true });
});
