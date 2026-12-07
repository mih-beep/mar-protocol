import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { MARStorage, MARCorruptionError } from '../src/mar-storage.js';
import { marCreateCheckpoint, marHash, MARCheckpoint } from '../src/mar-core.js';

const R = marHash('r');
async function tmp() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-st-'));
  return { dir, file: path.join(dir, 's.mar.json') };
}
function chain() {
  const g = marCreateCheckpoint('s', 0, null, R, 'g');
  const c1 = marCreateCheckpoint('s', 1, g.hash, R, 'c1');
  return { g, c1, checkpoints: { [g.hash]: g, [c1.hash]: c1 } as Record<string, MARCheckpoint> };
}
const state = (c = chain()) => ({ headHash: c.c1.hash, checkpoints: c.checkpoints, pointers: { '/a': 'x' }, patches: { u: ['p'] } });

test('aller-retour, aucun .tmp résiduel, absence de fichier = null', async () => {
  const { dir, file } = await tmp();
  const st = new MARStorage(file);
  assert.equal(await st.load(), null);
  await st.save(state());
  const loaded = await st.load();
  assert.equal(loaded?.protocol, 'MAR/1.1');
  assert.deepEqual((await fs.readdir(dir)).filter((f) => f.endsWith('.tmp')), []);
});

test('sauvegardes concurrentes sérialisées (plus d’ENOENT sur le .tmp partagé)', async () => {
  const { file } = await tmp();
  const st = new MARStorage(file);
  await Promise.all([st.save(state()), st.save(state()), st.save(state())]);
  assert.ok(await st.load());
});

test('patches/pointers falsifiés détectés (contentHash)', async () => {
  const { file } = await tmp();
  const st = new MARStorage(file);
  await st.save(state());
  const raw = JSON.parse(await fs.readFile(file, 'utf8'));
  raw.patches = { evil: ['@@ forgé @@'] };
  await fs.writeFile(file, JSON.stringify(raw));
  await assert.rejects(new MARStorage(file, { backup: false }).load(), MARCorruptionError);
});

test('headHash inconnu, checkpoint orphelin, structure invalide : erreurs MAR typées', async () => {
  const { file } = await tmp();
  const st = new MARStorage(file);
  // Fabrique des fichiers "cohérents" mais sémantiquement faux en passant par save() sur un état invalide
  await assert.rejects(st.save({ ...state(), headHash: 'f'.repeat(64) }), MARCorruptionError);
  const orphan = marCreateCheckpoint('s', 5, 'ab'.repeat(32), R, 'orphelin');
  await assert.rejects(st.save({ headHash: orphan.hash, checkpoints: { [orphan.hash]: orphan }, pointers: {}, patches: {} }), MARCorruptionError);

  await fs.writeFile(file, '{"protocol":"MAR/1.1","checkpoints":{"x":null}}');
  await assert.rejects(new MARStorage(file, { backup: false }).load(), MARCorruptionError);
  await fs.writeFile(file, '{"protocol":"MAR/9.9"}');
  await assert.rejects(new MARStorage(file, { backup: false }).load(), (e: any) => e.code === 'MAR_VERSION');
});

test('JSON tronqué : reprise automatique depuis .bak', async () => {
  const { file } = await tmp();
  const st = new MARStorage(file);
  await st.save(state());
  await st.save(state()); // 2e sauvegarde : le .bak reçoit la 1re version valide
  const good = await fs.readFile(file, 'utf8');
  await fs.writeFile(file, good.slice(0, Math.floor(good.length / 2)));
  const reload = new MARStorage(file);
  const s = await reload.load();
  assert.ok(s);
  assert.equal(reload.recoveredFromBackup, true);
});

test('un fichier corrompu n’écrase pas une bonne sauvegarde .bak', async () => {
  const { file } = await tmp();
  const st = new MARStorage(file);
  await st.save(state());
  await st.save(state());
  const bakBefore = await fs.readFile(file + '.bak', 'utf8');
  await fs.writeFile(file, 'garbage');
  await st.save(state());
  assert.ok(await fs.readFile(file + '.bak', 'utf8').then((b) => b === bakBefore));
});

test('HMAC optionnel : mauvaise clé ou MAC absent rejetés', async () => {
  const { file } = await tmp();
  await new MARStorage(file, { hmacKey: 'k1' }).save(state());
  assert.ok(await new MARStorage(file, { hmacKey: 'k1' }).load());
  await assert.rejects(new MARStorage(file, { hmacKey: 'k2', backup: false }).load(), MARCorruptionError);
  const raw = JSON.parse(await fs.readFile(file, 'utf8'));
  delete raw.mac;
  await fs.writeFile(file, JSON.stringify(raw));
  await assert.rejects(new MARStorage(file, { hmacKey: 'k1', backup: false }).load(), MARCorruptionError);
});

test('liaison inter-session : archive complète rechargée ; tête parente absente refusée à l’écriture', async () => {
  const { file } = await tmp();
  const a = marCreateCheckpoint('A', 0, null, R, 'a');
  const b = marCreateCheckpoint('B', 0, null, R, 'b', a.hash);
  const st = new MARStorage(file, { backup: false });
  await st.save({ headHash: b.hash, checkpoints: { [a.hash]: a, [b.hash]: b }, pointers: { A: a.hash, B: b.hash }, patches: {} });
  const loaded = await new MARStorage(file, { backup: false }).load();
  assert.equal((loaded?.checkpoints[b.hash] as MARCheckpoint).parentSessionHash, a.hash);
  await assert.rejects(
    st.save({ headHash: b.hash, checkpoints: { [b.hash]: b }, pointers: { B: b.hash }, patches: {} }),
    MARCorruptionError
  );
});

test('save copie l’état à l’appel : mutations ultérieures sans effet sur le fichier', async () => {
  const { file } = await tmp();
  const st = new MARStorage(file, { backup: false });
  const c = chain();
  const s = state(c);
  const pending = st.save(s);
  (s.pointers as Record<string, string>)['/a'] = 'mutated';
  (s.patches as Record<string, string[]>).u.push('ajout');
  (s.checkpoints[c.c1.hash] as any).summary = 'falsifié';
  s.headHash = 'f'.repeat(64);
  await pending;
  const loaded = await new MARStorage(file, { backup: false }).load();
  assert.ok(loaded);
  assert.equal(loaded.pointers['/a'], 'x');
  assert.deepEqual(loaded.patches.u, ['p']);
  assert.equal(loaded.checkpoints[c.c1.hash].summary, 'c1');
  assert.equal(loaded.headHash, c.c1.hash);
});

test('save concurrent : état modifié pendant une écriture en attente, fichier final valide', async () => {
  const { file } = await tmp();
  const st = new MARStorage(file, { backup: false });
  const s1 = state();
  const s2 = state();
  const p1 = st.save(s1);
  (s1.pointers as Record<string, string>)['/b'] = 'mut';
  const p2 = st.save(s2);
  (s2.pointers as Record<string, string>)['/c'] = 'mut2';
  await Promise.all([p1, p2]);
  const loaded = await new MARStorage(file, { backup: false }).load();
  assert.ok(loaded);
  assert.deepEqual(loaded.pointers, { '/a': 'x' });
});

test('échec du remplacement : erreur propagée, aucun temporaire résiduel', async () => {
  const { dir, file } = await tmp();
  await fs.mkdir(file); // la cible est un répertoire : le renommage échoue
  await assert.rejects(new MARStorage(file, { backup: false }).save(state()));
  assert.deepEqual((await fs.readdir(dir)).filter((f) => f.endsWith('.tmp')), []);
});

test('fichier principal et sauvegarde créés en 0600', { skip: process.platform === 'win32' }, async () => {
  const { file } = await tmp();
  const st = new MARStorage(file);
  await st.save(state());
  await st.save(state()); // la seconde écriture crée la sauvegarde .bak
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  assert.equal((await fs.stat(file + '.bak')).mode & 0o777, 0o600);
});
