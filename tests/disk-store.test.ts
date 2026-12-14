import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { MARAgent, MARDiskStore, MARContentStore, marVerifyAll, marSyncTab, ContentStoreError, MAROllama, type MARStore } from '../src/index.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mar-disk-'));
const KEY = 'k'.repeat(32);

function seal(store: MARStore, tab: string, turns: number, prefix = 'msg') {
  const agent = new MARAgent({ onSeal: store.onSeal });
  marSyncTab(agent, store, tab);
  for (let i = 0; i < turns; i++) {
    agent.addMessage(tab, `${prefix} ${tab} ${i} a`);
    agent.addMessage(tab, `${prefix} ${tab} ${i} b`);
    agent.createMemoryCheckpoint(tab, `tour ${i}`);
  }
}
const files = (dir: string, sub: string) => fs.readdirSync(path.join(dir, sub)).flatMap((d) => fs.readdirSync(path.join(dir, sub, d)).map((f) => path.join(dir, sub, d, f)));

test('store disque : scelle, rouvre, relit, vérifie ; mêmes résultats que le store mémoire', () => {
  const dir = tmp();
  const disk = new MARDiskStore({ dir, durable: false });
  const mem = new MARContentStore();
  seal(disk, 'a', 12); seal(mem, 'a', 12);
  assert.deepEqual(disk.fullHistory('a'), mem.fullHistory('a'));
  assert.equal(disk.headOf('a')!.hash, mem.headOf('a')!.hash);
  const reopened = new MARDiskStore({ dir });
  assert.deepEqual(reopened.tabs(), ['a']);
  assert.equal(reopened.verifiedHead('a')!.depth, 11);
  assert.deepEqual(reopened.fullHistory('a'), mem.fullHistory('a'));
  assert.equal(reopened.stats().checkpoints, 12);
  fs.rmSync(dir, { recursive: true });
});

test('store disque : lecture paresseuse, caches bornés', () => {
  const dir = tmp();
  const s = new MARDiskStore({ dir, durable: false, cacheCheckpoints: 16, cacheBytes: 2000 });
  seal(s, 'a', 300);
  const r = new MARDiskStore({ dir, cacheCheckpoints: 16, cacheBytes: 2000 });
  assert.equal(r.stats().cachedCheckpoints, 1, "l'ouverture ne lit que la tête de chaque onglet (1 onglet), pas les 300 checkpoints");
  assert.equal(r.stats().cachedContentBytes, 0, "aucun contenu n'est chargé à l'ouverture");
  const head = r.headOf('a')!;
  assert.deepEqual(r.contentOf(head.hash), ['msg a 299 a', 'msg a 299 b']);
  r.verifiedHead('a'); // parcourt les 300 maillons
  r.fullHistory('a'); // relit les 300 lots
  assert.ok(r.stats().cachedCheckpoints <= 16);
  assert.ok(r.stats().cachedContentBytes <= 2000);
  fs.rmSync(dir, { recursive: true });
});

test('store disque : contenu, checkpoint ou fichier de têtes altérés sont détectés', () => {
  const dir = tmp();
  const s = new MARDiskStore({ dir, durable: false });
  seal(s, 'a', 5);
  const head = s.headOf('a')!;
  const contentFile = files(dir, 'content').find((f) => f.includes(head.hash))!;
  fs.writeFileSync(contentFile, JSON.stringify(['msg a 4 a', 'MODIFIÉ']));
  assert.throws(() => new MARDiskStore({ dir }).contentOf(head.hash), ContentStoreError);
  assert.throws(() => new MARDiskStore({ dir }).fullHistory('a'), ContentStoreError);

  const dir2 = tmp();
  const s2 = new MARDiskStore({ dir: dir2, durable: false });
  seal(s2, 'a', 5);
  const mid = s2.lookup(s2.headOf('a')!.parentHash!)!;
  const cpFile = files(dir2, 'checkpoints').find((f) => f.includes(mid.hash))!;
  fs.writeFileSync(cpFile, fs.readFileSync(cpFile, 'utf8').replace(mid.summary, 'tour X'));
  assert.throws(() => new MARDiskStore({ dir: dir2 }).verifiedHead('a'), ContentStoreError);
  fs.unlinkSync(cpFile);
  assert.throws(() => new MARDiskStore({ dir: dir2 }).verifiedHead('a'), ContentStoreError);

  const dir3 = tmp();
  seal(new MARDiskStore({ dir: dir3, durable: false }), 'a', 3);
  fs.writeFileSync(path.join(dir3, 'heads.json'), '{ pas du json');
  assert.throws(() => new MARDiskStore({ dir: dir3 }), ContentStoreError);
  for (const d of [dir, dir2, dir3]) fs.rmSync(d, { recursive: true });
});

test('store disque : branche, parent manquant et contenu incohérent refusés, rien n\'est écrit', () => {
  const dir = tmp();
  const s = new MARDiskStore({ dir, durable: false });
  const agent = new MARAgent({ onSeal: s.onSeal });
  agent.addMessage('a', 'x'); const c0 = agent.createMemoryCheckpoint('a', 'zéro');
  agent.addMessage('a', 'y'); agent.createMemoryCheckpoint('a', 'un');
  const before = files(dir, 'checkpoints').length;
  assert.throws(() => s.onSeal(c0, ['x']), ContentStoreError); // branche : la tête n'est plus c0
  assert.throws(() => s.onSeal({ ...c0, merkleRoot: 'f'.repeat(64) }, ['x']), ContentStoreError);
  const other = new MARAgent();
  other.addMessage('b', 'z'); const orphan0 = other.createMemoryCheckpoint('b', 'g');
  other.addMessage('b', 'w'); const orphan1 = other.createMemoryCheckpoint('b', 'h');
  assert.throws(() => s.onSeal(orphan1, ['w']), ContentStoreError); // parent absent
  assert.equal(files(dir, 'checkpoints').length, before);
  void orphan0;
  fs.rmSync(dir, { recursive: true });
});

test('store disque : MAC (hmacKey) refuse un checkpoint ou des têtes modifiés / une mauvaise clé', () => {
  const dir = tmp();
  seal(new MARDiskStore({ dir, hmacKey: KEY, durable: false }), 'a', 4);
  assert.equal(new MARDiskStore({ dir, hmacKey: KEY }).verifiedHead('a')!.depth, 3);
  assert.throws(() => new MARDiskStore({ dir, hmacKey: 'x'.repeat(32) }), ContentStoreError); // têtes : MAC faux
  assert.throws(() => new MARDiskStore({ dir, hmacKey: 'court' }), ContentStoreError);
  // un checkpoint réécrit SANS MAC valide est refusé même si son empreinte est correcte
  const s = new MARDiskStore({ dir, hmacKey: KEY });
  const head = s.headOf('a')!;
  const cpFile = files(dir, 'checkpoints').find((f) => f.includes(head.hash))!;
  fs.writeFileSync(cpFile, JSON.stringify({ cp: head }));
  assert.throws(() => new MARDiskStore({ dir, hmacKey: KEY }), ContentStoreError);
  fs.rmSync(dir, { recursive: true });
});

test('store disque : reprise après arrêt brutal (têtes perdues ou en retard sur le journal)', () => {
  const dir = tmp();
  const s = new MARDiskStore({ dir, durable: false });
  seal(s, 'a', 6); seal(s, 'b', 3);
  const headA = s.headOf('a')!.hash;
  fs.unlinkSync(path.join(dir, 'heads.json')); // têtes perdues : reconstruites depuis le journal
  const r = new MARDiskStore({ dir });
  assert.equal(r.headOf('a')!.hash, headA);
  assert.deepEqual(r.tabs().sort(), ['a', 'b']);
  // têtes en retard d'un scellement (arrêt entre le journal et heads.json)
  const old = fs.readFileSync(path.join(dir, 'heads.json'), 'utf8');
  seal(r, 'a', 1);
  const newer = r.headOf('a')!.hash;
  fs.writeFileSync(path.join(dir, 'heads.json'), old);
  assert.equal(new MARDiskStore({ dir }).headOf('a')!.hash, newer);
  fs.rmSync(dir, { recursive: true });
});

test('store disque : sessions séparées, vérification globale, et branché sur MAROllama', async () => {
  const dir = tmp();
  const store = new MARDiskStore({ dir, durable: false });
  const fetchOk = (async () => new Response(JSON.stringify({ message: { content: 'ok' } }), { status: 200 })) as unknown as typeof fetch;
  const med = new MAROllama({ model: 'm', store, fetch: fetchOk });
  await med.chat('medecin', 'Patient X, allergie à la pénicilline');
  await med.chat('avocat', 'Dossier Y, délai de prescription');
  await med.chat('medecin', 'Suite');
  const report = marVerifyAll(store, { deep: true });
  assert.deepEqual(report.map((r) => [r.tab, r.ok, r.messages]), [['avocat', true, 2], ['medecin', true, 4]]);
  assert.ok(!med.history('avocat').some((m) => m.content.includes('Patient X')));
  // après redémarrage, la conversation reprend depuis le disque
  const again = new MAROllama({ model: 'm', store: new MARDiskStore({ dir }), fetch: fetchOk });
  assert.equal(again.history('medecin').length, 4);
  await again.chat('medecin', 'Encore');
  assert.equal(new MARDiskStore({ dir }).fullHistory('medecin').length, 6);
  // une altération sur le disque est signalée par la vérification globale
  const h = store.headOf('avocat')!;
  fs.writeFileSync(files(dir, 'content').find((f) => f.includes(h.hash))!, JSON.stringify(['a', 'b']));
  const bad = marVerifyAll(new MARDiskStore({ dir }), { deep: true });
  assert.deepEqual(bad.map((r) => [r.tab, r.ok]), [['avocat', false], ['medecin', true]]);
  fs.rmSync(dir, { recursive: true });
});
