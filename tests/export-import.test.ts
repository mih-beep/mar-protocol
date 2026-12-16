import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { POSIX_ONLY } from './helpers/platform.js';
import {
  MARAgent, MARContentStore, MARDiskStore, MARMediaStore, marMediaMessage, marExportFile, marImportFile, marVerifyFile, marReadFile, marScanStore,
  marVerifyAll, marSyncTab, sealedItems, zipRead, zipWrite, MARFileError, type MARStore
} from '../src/index.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mar-file-'));
function fill(store: MARStore, tab: string, messages: number, tag = tab, media: ReturnType<MARMediaStore['put']>[] = []) {
  const agent = new MARAgent({ onSeal: store.onSeal });
  marSyncTab(agent, store, tab);
  for (let i = 0; i < messages; i += 2) {
    agent.addMessage(tab, JSON.stringify({ role: 'user', content: `${tag} question ${i}` }));
    agent.addMessage(tab, media[i / 2] ? marMediaMessage('assistant', `${tag} réponse ${i}`, [media[i / 2]]) : JSON.stringify({ role: 'assistant', content: `${tag} réponse ${i}` }));
    agent.createMemoryCheckpoint(tab, `${tag} ${i}`);
  }
}
const heads = (s: MARStore) => Object.fromEntries(s.tabs().sort().map((t) => [t, s.headOf(t)!.hash]));
const png = (n: number) => Buffer.from([0x89, 0x50, 0x4e, 0x47, n, n + 1, n + 2, ...Array.from({ length: 200 }, (_, i) => (i * 7 + n) & 255)]);

test('médias : fichiers privés (0600) et répertoire privé (0700) sous POSIX', { skip: POSIX_ONLY }, () => {
  const root = tmp();
  try {
    const dir = path.join(root, 'media'); const store = new MARMediaStore(dir);
    const ref = store.put(png(7), { mime: 'image/png', name: 'privé.png' });
    const file = path.join(dir, ref.sha256.slice(0, 2), ref.sha256);
    assert.equal(fs.statSync(file).mode & 0o077, 0);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o077, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('.mar : 3 sessions de 50 messages exportées d\'un coup, 150 messages, vérification OK, binaire compressé', async () => {
  const store = new MARContentStore();
  for (const t of ['alpha', 'beta', 'gamma']) fill(store, t, 50);
  const scan = marScanStore(store, 'all');
  assert.equal(scan.sessions.length, 3); assert.equal(scan.messages, 150);
  const out = await marExportFile(store, { sessions: 'all', agent: 'Assistant', now: new Date('2026-12-13T10:00:00Z') });
  assert.equal(out.defaultName, 'Assistant-2026-12-13.mar');
  assert.equal(out.manifest.sessions.reduce((n, s) => n + s.messages, 0), 150);
  const v = marVerifyFile(out.bytes);
  assert.ok(v.ok); if (v.ok) { assert.equal(v.messages, 150); assert.equal(v.sessions.length, 3); }
  assert.equal(out.bytes.subarray(0, 2).toString(), 'PK');
  assert.ok(!out.bytes.includes(Buffer.from('question 10')), 'le texte ne doit pas apparaître en clair');
});

test('.mar : l\'export est reproductible (mêmes données, mêmes octets)', async () => {
  const store = new MARContentStore(); fill(store, 'a', 20);
  const now = new Date('2026-01-02T03:04:05Z');
  const x = await marExportFile(store, { sessions: ['a'], now }); const y = await marExportFile(store, { sessions: ['a'], now });
  assert.ok(x.bytes.equals(y.bytes));
});

test('.mar : un octet modifié, n\'importe où dans le fichier, est toujours refusé (import et vérification)', async () => {
  const store = new MARContentStore(); fill(store, 'a', 8); fill(store, 'b', 6);
  const { bytes } = await marExportFile(store, { sessions: 'all' });
  assert.ok(bytes.length < 6000, `fichier de test inattendu : ${bytes.length}`);
  const target = new MARContentStore();
  for (let i = 0; i < bytes.length; i++) {
    const bad = Buffer.from(bytes); bad[i] ^= 0x01;
    assert.equal(marVerifyFile(bad).ok, false, `octet ${i} modifié et pourtant accepté`);
    await assert.rejects(() => marImportFile(bad, { store: target }), MARFileError, `octet ${i}`);
  }
  assert.deepEqual(target.tabs(), [], 'un import refusé n\'écrit rien');
  const truncated = bytes.subarray(0, bytes.length - 40);
  assert.equal(marVerifyFile(truncated).ok, false);
  const v = marVerifyFile(bytes); assert.ok(v.ok);
});

test('.mar : message clair quand le contenu a été falsifié ET le fichier reconstruit (hash du checkpoint invalide)', async () => {
  const store = new MARContentStore(); fill(store, 'a', 6);
  const { bytes } = await marExportFile(store, { sessions: ['a'] });
  const files = zipRead(bytes);
  const line = files.get('checkpoints/a.jsonl')!.toString('utf8');
  const forged = line.replace(/"merkleRoot":"[0-9a-f]{64}"/, `"merkleRoot":"${'0'.repeat(64)}"`);
  assert.notEqual(forged, line);
  // l'attaquant recalcule l'empreinte du fichier, le manifeste et l'empreinte globale du conteneur : le hash du checkpoint le trahit
  const { sha256Hex } = await import('../src/index.js');
  const man = JSON.parse(files.get('manifest.json')!.toString('utf8'));
  man.files['checkpoints/a.jsonl'] = sha256Hex(Buffer.from(forged));
  const rebuilt = zipWrite([{ name: 'manifest.json', data: Buffer.from(JSON.stringify(man)) }, { name: 'checkpoints/a.jsonl', data: Buffer.from(forged) }]);
  const v = marVerifyFile(rebuilt);
  assert.equal(v.ok, false);
  if (!v.ok) assert.match(v.error, /altéré/);
  assert.throws(() => marReadFile(rebuilt), /altéré/);
});

test('.mar : portabilité — export du PC A, import sur le PC B (store disque vide) : sessions et hashs identiques', async () => {
  const a = new MARDiskStore({ dir: tmp(), durable: false });
  for (const t of ['alpha', 'beta', 'gamma']) fill(a, t, 50);
  const { bytes } = await marExportFile(a, { sessions: 'all' });
  const file = path.join(tmp(), 'tout.mar'); fs.writeFileSync(file, bytes);
  const dirB = tmp();
  const b = new MARDiskStore({ dir: dirB, durable: false });
  const r = await marImportFile(fs.readFileSync(file), { store: b });
  assert.equal(r.imported, 3); assert.equal(r.messagesAdded, 150);
  assert.deepEqual(heads(b), heads(a));
  for (const t of b.tabs()) assert.deepEqual(b.fullHistory(t), a.fullHistory(t));
  const reopened = new MARDiskStore({ dir: dirB });
  assert.deepEqual(heads(reopened), heads(a));
  assert.ok(marVerifyAll(reopened, { deep: true }).every((x) => x.ok));
  // et le tour est joué dans l'autre sens : mêmes octets si on ré-exporte ? non (date), mais mêmes sessions
  const again = await marExportFile(reopened, { sessions: 'all' });
  assert.deepEqual(again.manifest.sessions, (await marExportFile(a, { sessions: 'all' })).manifest.sessions);
});

test('.mar : une seule session par défaut ; session inconnue refusée', async () => {
  const store = new MARContentStore(); fill(store, 'a', 4); fill(store, 'b', 4);
  const one = await marExportFile(store, { sessions: ['a'] });
  assert.deepEqual(one.manifest.sessions.map((s) => s.id), ['a']);
  await assert.rejects(() => marExportFile(store, { sessions: ['zzz'] }), /inconnue/);
  await assert.rejects(() => marExportFile(new MARContentStore(), { sessions: 'all' }), /rien à exporter/);
});

test('.mar : sessions liées — l\'ancêtre d\'une autre session est inclus pour que la chaîne se vérifie', async () => {
  const store = new MARContentStore();
  fill(store, 'parent', 6);
  const agent = new MARAgent({ onSeal: store.onSeal });
  agent.linkSession('enfant', store.headOf('parent')!.hash);
  agent.addMessage('enfant', JSON.stringify({ role: 'user', content: 'suite' })); agent.addMessage('enfant', JSON.stringify({ role: 'assistant', content: 'ok' }));
  agent.createMemoryCheckpoint('enfant', 'suite');
  const out = await marExportFile(store, { sessions: ['enfant'] });
  assert.deepEqual(out.manifest.sessions.map((s) => [s.id, s.linked ?? false]), [['enfant', false], ['parent', true]]);
  const target = new MARContentStore();
  const r = await marImportFile(out.bytes, { store: target });
  assert.equal(r.sessions.find((s) => s.id === 'parent')!.status, 'linked-added');
  assert.equal(target.headOf('enfant')!.hash, store.headOf('enfant')!.hash);
});

// --- médias -----------------------------------------------------------------------------------------------------------
test('médias : --no-media = texte + empreintes seulement ; à l\'import « 3 médias manquants » sans erreur', async () => {
  const media = new MARMediaStore(tmp());
  const refs = [1, 2, 3].map((n) => media.put(png(n), { mime: 'image/png', name: `img${n}.png` }));
  const store = new MARContentStore(); fill(store, 'photos', 6, 'photos', refs);
  const asked: number[] = [];
  const light = await marExportFile(store, { sessions: ['photos'], media, includeMedia: (scan) => { asked.push(scan.images); return false; } });
  assert.deepEqual(asked, [3]);
  const heavy = await marExportFile(store, { sessions: ['photos'], media, includeMedia: true });
  assert.equal(light.mediaIncluded, 0); assert.equal(heavy.mediaIncluded, 3);
  assert.ok(heavy.bytes.length > light.bytes.length);
  assert.deepEqual(light.manifest.media.map((m) => m.included), [false, false, false]);
  assert.equal(light.manifest.media.length, 3);
  assert.ok(Object.keys(light.manifest.files).every((f) => !f.startsWith('media/')));
  const r = await marImportFile(light.bytes, { store: new MARContentStore(), media: new MARMediaStore(tmp()) });
  assert.equal(r.media.missing.length, 3); assert.equal(r.media.linked + r.media.extracted, 0);
  assert.deepEqual(r.media.missing.map((m) => m.name).sort(), ['img1.png', 'img2.png', 'img3.png']);
});

test('médias : à l\'import, lier par empreinte (appareil), sinon extraire du fichier, sinon « manquant »', async () => {
  const src = new MARMediaStore(tmp());
  const refs = [1, 2, 3].map((n) => src.put(png(n), { mime: 'image/png', name: `img${n}.png` }));
  const store = new MARContentStore(); fill(store, 'p', 6, 'p', refs);
  // le fichier contient seulement l'image 1 : on simule en retirant les deux autres de la source avant l'export
  fs.rmSync(path.join(src.dir, refs[1].sha256.slice(0, 2), refs[1].sha256)); fs.rmSync(path.join(src.dir, refs[2].sha256.slice(0, 2), refs[2].sha256));
  const out = await marExportFile(store, { sessions: ['p'], media: src, includeMedia: true });
  assert.equal(out.mediaIncluded, 1); assert.equal(out.mediaUnavailable.length, 2);
  // l'appareil de destination a déjà l'image 2 quelque part (Bureau/Photos), sous un autre nom
  const desk = tmp(); fs.mkdirSync(path.join(desk, 'Photos')); fs.writeFileSync(path.join(desk, 'Photos', 'vacances.jpg'), png(2));
  const dest = new MARMediaStore(tmp());
  const r = await marImportFile(out.bytes, { store: new MARContentStore(), media: dest, mediaSearchDirs: [desk] });
  assert.equal(r.media.extracted, 1); assert.equal(r.media.linked, 1); assert.deepEqual(r.media.missing.map((m) => m.name), ['img3.png']);
  assert.ok(dest.has(refs[0].sha256) && dest.has(refs[1].sha256) && !dest.has(refs[2].sha256));
  assert.ok(dest.read(refs[1].sha256)!.equals(png(2)));
});

test('médias : un fichier média altéré sur le disque n\'est pas exporté comme s\'il était bon', async () => {
  const media = new MARMediaStore(tmp()); const ref = media.put(png(9), { mime: 'image/png' });
  fs.writeFileSync(path.join(media.dir, ref.sha256.slice(0, 2), ref.sha256), png(10));
  const store = new MARContentStore(); fill(store, 'p', 2, 'p', [ref]);
  const out = await marExportFile(store, { sessions: ['p'], media, includeMedia: true });
  assert.equal(out.mediaIncluded, 0); assert.equal(out.mediaUnavailable.length, 1);
});

// --- fusion -----------------------------------------------------------------------------------------------------------
test('fusion : sessions nouvelles ajoutées, sessions prolongées, tête locale plus avancée conservée, jamais de doublon', async () => {
  const origin = new MARContentStore();
  fill(origin, 'commune', 6); fill(origin, 'nouvelle', 4); fill(origin, 'locale-avance', 4);
  const file = await marExportFile(origin, { sessions: 'all' });
  // l'appareil a une version plus ancienne de « commune » et plus récente de « locale-avance »
  const local = new MARContentStore();
  const early = new MARContentStore(); fill(early, 'commune', 2);
  for (const cp of [early.headOf('commune')!]) local.onSeal(cp, early.contentOf(cp.hash)!);
  for (let c = origin.headOf('locale-avance'); c; c = c.parentHash ? origin.lookup(c.parentHash) : undefined) void c;
  // reconstitue « locale-avance » côté local, puis la prolonge localement
  const chainOf = (s: MARStore, t: string) => { const l = []; for (let c = s.headOf(t); c; c = c.parentHash ? s.lookup(c.parentHash) : undefined) l.unshift(c); return l; };
  for (const c of chainOf(origin, 'locale-avance')) local.onSeal(c, origin.contentOf(c.hash)!);
  const agent = new MARAgent({ onSeal: local.onSeal }); marSyncTab(agent, local, 'locale-avance');
  agent.addMessage('locale-avance', JSON.stringify({ role: 'user', content: 'plus récent ici' })); agent.addMessage('locale-avance', JSON.stringify({ role: 'assistant', content: 'oui' }));
  agent.createMemoryCheckpoint('locale-avance', 'local');
  const localHeadBefore = local.headOf('locale-avance')!.hash;

  const r = await marImportFile(file.bytes, { store: local });
  const st = Object.fromEntries(r.sessions.map((s) => [s.id, s.status]));
  assert.deepEqual(st, { commune: 'extended', 'locale-avance': 'local-ahead', nouvelle: 'added' });
  assert.equal(local.headOf('locale-avance')!.hash, localHeadBefore);
  assert.equal(local.headOf('commune')!.hash, origin.headOf('commune')!.hash);
  assert.deepEqual(local.fullHistory('commune'), origin.fullHistory('commune'));
  assert.equal(sealedItems(local, 'commune').length, 6, 'pas de doublon');
  // réimport : rien ne change
  const again = await marImportFile(file.bytes, { store: local });
  assert.equal(again.messagesAdded, 0); assert.ok(again.sessions.every((s) => s.status === 'unchanged' || s.status === 'local-ahead'));
});

test('fusion : conflit (même session, historiques différents) → annulation par défaut sans rien écrire ; « garder le local » importe le reste', async () => {
  const a = new MARContentStore(); fill(a, 'x', 4, 'version-A'); fill(a, 'neuf', 2);
  const b = new MARContentStore(); fill(b, 'x', 4, 'version-B');
  const file = await marExportFile(a, { sessions: 'all' });
  const before = heads(b);
  await assert.rejects(() => marImportFile(file.bytes, { store: b }), /existe déjà ici avec un historique différent/);
  assert.deepEqual(heads(b), before);
  const asked: string[] = [];
  const r = await marImportFile(file.bytes, { store: b, onConflict: (c) => { asked.push(c.session); return 'keep'; } });
  assert.deepEqual(asked, ['x']); assert.equal(r.conflicts.length, 1);
  assert.equal(b.headOf('x')!.hash, before.x);
  assert.ok(b.headOf('neuf'));
  assert.equal(r.sessions.find((s) => s.id === 'x')!.status, 'conflict-kept');
});

test('import : dryRun n\'écrit rien ; empreintes attendues (expectedHeads) comparées', async () => {
  const store = new MARContentStore(); fill(store, 'a', 4);
  const { bytes } = await marExportFile(store, { sessions: ['a'] });
  const target = new MARContentStore();
  const r = await marImportFile(bytes, { store: target, dryRun: true });
  assert.equal(r.dryRun, true); assert.deepEqual(target.tabs(), []);
  assert.equal(r.messagesAdded, 4);
  assert.ok(marVerifyFile(bytes, { a: store.headOf('a')!.hash }).ok);
  const bad = marVerifyFile(bytes, { a: 'f'.repeat(64) });
  assert.equal(bad.ok, false);
});

test('zip : noms dangereux, doublons et bombes refusés', () => {
  assert.throws(() => zipWrite([{ name: '../evil', data: Buffer.from('x') }]), /refusé/);
  assert.throws(() => zipWrite([{ name: '/abs', data: Buffer.from('x') }]), /refusé/);
  assert.throws(() => zipWrite([{ name: 'a', data: Buffer.from('x') }, { name: 'a', data: Buffer.from('y') }]), /double/);
  const big = zipWrite([{ name: 'a', data: Buffer.alloc(5_000_000) }]);
  assert.throws(() => zipRead(big, { maxEntryBytes: 1000 }), /trop grosse/);
  assert.equal(zipRead(big).get('a')!.length, 5_000_000);
  assert.throws(() => zipRead(Buffer.from('{"json":true}')), /\.mar/);
});
