import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { MARContentStore } from '../src/content-store.js';
import { MARAgent } from '../src/adapters/mar-agent.js';
import { marExportFile, marReadFile, marVerifyFile } from '../src/mar-file.js';
import { marSyncFiles } from '../src/sync.js';
import { marGenerateSigningKeys } from '../src/signature.js';
import { main } from '../src/cli.js';

/** Un store avec des sessions : { id: [textes…] }, un checkpoint par texte. */
function mk(spec: Record<string, string[]>): MARContentStore {
  const s = new MARContentStore(); const a = new MARAgent({ onSeal: s.onSeal });
  for (const [id, texts] of Object.entries(spec)) for (const t of texts) { a.addMessage(id, JSON.stringify({ role: 'user', content: t })); a.createMemoryCheckpoint(id, t.slice(0, 20)); }
  return s;
}
const file = async (s: MARContentStore) => (await marExportFile(s, { sessions: 'all', now: new Date('2026-12-15T00:00:00Z') })).bytes;
const ids = (b: Buffer) => marReadFile(b).manifest.sessions.map((x) => `${x.id}:${x.head.depth}`).sort();

test('sessions disjointes : le résultat contient les deux, les originaux ne sont pas touchés', async () => {
  const A = await file(mk({ alice: ['a1', 'a2'] })), B = await file(mk({ bob: ['b1'] }));
  const before = [Buffer.from(A), Buffer.from(B)];
  const r = await marSyncFiles(A, B);
  assert.deepEqual(ids(r.bytes), ['alice:1', 'bob:0']);
  assert.deepEqual(r.sessions.map((s) => s.status), ['only-first', 'only-second']);
  assert.equal(marVerifyFile(r.bytes).ok, true);
  assert.ok(A.equals(before[0]) && B.equals(before[1]));
  assert.equal(r.changedFirst, true); assert.equal(r.changedSecond, true);
});

test('sessions communes identiques : rien ne change ; l\'une prolonge l\'autre : la plus avancée gagne, sans perte', async () => {
  const same = await file(mk({ s: ['x', 'y'] }));
  const r0 = await marSyncFiles(same, same);
  assert.deepEqual(r0.sessions.map((s) => s.status), ['identical']); assert.equal(r0.changedFirst || r0.changedSecond, false);
  const short = await file(mk({ s: ['x'] })), long = await file(mk({ s: ['x', 'y', 'z'] }));
  const r1 = await marSyncFiles(short, long);
  assert.deepEqual(r1.sessions.map((s) => s.status), ['second-ahead']); assert.deepEqual(ids(r1.bytes), ['s:2']);
  const r2 = await marSyncFiles(long, short);
  assert.deepEqual(r2.sessions.map((s) => s.status), ['first-ahead']); assert.deepEqual(ids(r2.bytes), ['s:2']);
  assert.equal(r1.changedFirst, true); assert.equal(r1.changedSecond, false);
});

test('conflit (même session, historiques différents) : abort par défaut, first / second au choix, jamais de mélange silencieux', async () => {
  const A = await file(mk({ s: ['commun', 'version A'], t: ['t'] })), B = await file(mk({ s: ['commun', 'version B'], u: ['u'] }));
  await assert.rejects(marSyncFiles(A, B), /divergé.*s/);
  await assert.rejects(marSyncFiles(A, B, { onConflict: 'abort' }), /aucun fichier n'a été modifié/i);
  const first = await marSyncFiles(A, B, { onConflict: 'first' });
  const second = await marSyncFiles(A, B, { onConflict: () => 'second' });
  assert.deepEqual(first.conflicts, ['s']); assert.deepEqual(ids(first.bytes), ['s:1', 't:0', 'u:0']);
  assert.equal(first.sessions.find((x) => x.id === 's')!.kept, 'first');
  const head = (b: Buffer) => marReadFile(b).manifest.sessions.find((x) => x.id === 's')!.head.hash;
  assert.equal(head(first.bytes), marReadFile(A).manifest.sessions.find((x) => x.id === 's')!.head.hash);
  assert.equal(head(second.bytes), marReadFile(B).manifest.sessions.find((x) => x.id === 's')!.head.hash);
  assert.notEqual(head(first.bytes), head(second.bytes));
  assert.equal(marVerifyFile(first.bytes).ok && marVerifyFile(second.bytes).ok, true);
});

test('un fichier altéré ou une signature de confiance manquante bloque la synchronisation avant toute fusion', async () => {
  const A = await file(mk({ s: ['x'] })), B = await file(mk({ t: ['y'] }));
  const bad = Buffer.from(B); bad[40] ^= 1;
  await assert.rejects(marSyncFiles(A, bad));
  await assert.rejects(marSyncFiles(A, B, { trustFirst: { requireSignature: true } }), /signature/i);
  const K = marGenerateSigningKeys();
  const signed = (await marSyncFiles(A, B, { signingKey: K.privateKey })).bytes;
  assert.equal(marVerifyFile(signed, {}, { trustedPublicKey: K.publicKey }).ok, true);
});

test('CLI : mar sync écrit un nouveau fichier, refuse d\'écraser un original, --dry-run n\'écrit rien', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sy-')); const out: string[] = [];
  const io = { cwd: dir, out: (s: string) => out.push(s), err: (s: string) => out.push(s), env: {} } as unknown as Parameters<typeof main>[1];
  fs.writeFileSync(path.join(dir, 'a.mar'), await file(mk({ s: ['x', 'A'] }))); fs.writeFileSync(path.join(dir, 'b.mar'), await file(mk({ s: ['x', 'B'], t: ['t'] })));
  assert.equal(await main(['sync', 'a.mar', 'b.mar', '-o', 'm.mar'], io), 1, 'conflit sans choix : abort');
  assert.ok(!fs.existsSync(path.join(dir, 'm.mar')));
  assert.equal(await main(['sync', 'a.mar', 'b.mar', '-o', 'a.mar', '--on-conflict', 'first'], io), 2);
  assert.equal(await main(['sync', 'a.mar', 'b.mar', '--on-conflict', 'first'], io), 2, '-o obligatoire');
  assert.equal(await main(['sync', 'a.mar', 'b.mar', '-o', 'm.mar', '--on-conflict', 'second', '--dry-run'], io), 0);
  assert.ok(!fs.existsSync(path.join(dir, 'm.mar')));
  const a0 = fs.readFileSync(path.join(dir, 'a.mar'));
  assert.equal(await main(['sync', 'a.mar', 'b.mar', '-o', 'm.mar', '--on-conflict', 'second'], io), 0);
  assert.deepEqual(ids(fs.readFileSync(path.join(dir, 'm.mar'))), ['s:1', 't:0']);
  assert.ok(a0.equals(fs.readFileSync(path.join(dir, 'a.mar'))), 'original intact');
});
