import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { MARContentStore } from '../src/content-store.js';
import { MARAgent } from '../src/adapters/mar-agent.js';
import { marExportFile, marVerifyFile, marReadFile } from '../src/mar-file.js';
import { marGenerateSigningKeys, marKeyFingerprint } from '../src/signature.js';
import { marParseRevocations, marRevoke } from '../src/revocation.js';
import { zipRead, zipWrite } from '../src/zip.js';
import { main } from '../src/cli.js';

const K = [0, 1, 2, 3].map(() => marGenerateSigningKeys());
const AUTH = marGenerateSigningKeys();
const store = (() => { const s = new MARContentStore(); const a = new MARAgent({ onSeal: s.onSeal }); a.addMessage('acte', JSON.stringify({ role: 'user', content: 'acte officiel' })); a.createMemoryCheckpoint('acte', 'x'); return s; })();
const exp = (keys: { privateKey: string }[]) => marExportFile(store, { sessions: 'all', signingKey: keys[0]?.privateKey, signingKeys: keys.slice(1).map((k) => k.privateKey), now: new Date('2026-12-15T00:00:00Z') }).then((r) => r.bytes);
const pubs = (ix: number[]) => ix.map((i) => K[i].publicKey);

test('k=2 sur n=3 : deux signatures de confiance → accepté ; une seule → refusé ; une clé inconnue ne compte pas', async () => {
  const two = await exp([K[0], K[1]]);
  const ok = marVerifyFile(two, {}, { trustedPublicKeys: pubs([0, 1, 2]), threshold: 2 });
  assert.equal(ok.ok, true); if (ok.ok) { assert.equal(ok.trust.trustedCount, 2); assert.equal(ok.trust.signature, 'trusted'); assert.equal(ok.trust.signers!.length, 2); }
  const one = await exp([K[0]]);
  const r1 = marVerifyFile(one, {}, { trustedPublicKeys: pubs([0, 1, 2]), threshold: 2 });
  assert.equal(r1.ok, false); if (!r1.ok) assert.match(r1.error, /insuffisantes : 1 sur 2/);
  const stranger = await exp([K[0], K[3]]); // K[3] valide mais hors liste de confiance
  assert.equal(marVerifyFile(stranger, {}, { trustedPublicKeys: pubs([0, 1, 2]), threshold: 2 }).ok, false);
  assert.equal(marVerifyFile(stranger, {}, { trustedPublicKeys: pubs([0, 1, 2]), threshold: 1 }).ok, true);
  assert.equal(marVerifyFile(await exp([]), {}, { trustedPublicKeys: pubs([0, 1, 2]), threshold: 2 }).ok, false, 'non signé');
  assert.equal(marVerifyFile(two, {}, { requireSignature: true, threshold: 2 }).ok, false, 'k sans liste : k signatures valides quelconques');
  assert.equal(marVerifyFile(one, {}, { requireSignature: true, threshold: 2 }).ok, false);
});

test('compatibilité : un fichier à une signature garde son format (seal seul), la vérification à clé unique est inchangée', async () => {
  const one = await exp([K[0]]);
  const m = marReadFile(one).manifest; assert.ok(m.seal); assert.equal(m.cosigns, undefined);
  assert.equal(marVerifyFile(one, {}, { trustedPublicKey: K[0].publicKey }).ok, true);
  const bad = marVerifyFile(one, {}, { trustedPublicKey: K[1].publicKey }); assert.equal(bad.ok, false); if (!bad.ok) assert.match(bad.error, /autre clé/);
});

test('multi-signature : une cosignature falsifiée, dupliquée ou retirée est détectée', async () => {
  const two = await exp([K[0], K[1]]);
  const z = zipRead(two, { requireSeal: true });
  const man = JSON.parse(z.get('manifest.json')!.toString('utf8'));
  const rez = (m: unknown) => zipWrite([...z.entries()].map(([n, d]) => ({ name: n, data: n === 'manifest.json' ? Buffer.from(JSON.stringify(m, null, 1)) : d })));
  const forged = structuredClone(man); forged.cosigns[0].signature = '00'.repeat(64); assert.equal(marVerifyFile(rez(forged)).ok, false);
  const dup = structuredClone(man); dup.cosigns = [dup.seal]; assert.equal(marVerifyFile(rez(dup)).ok, false);
  const orphan = structuredClone(man); delete orphan.seal; assert.equal(marVerifyFile(rez(orphan)).ok, false);
  const stripped = structuredClone(man); delete stripped.cosigns; // retirer une cosignature : le fichier reste valide mais k=2 n'est plus atteint
  assert.equal(marVerifyFile(rez(stripped), {}, { trustedPublicKeys: pubs([0, 1]), threshold: 2 }).ok, false);
});

test('révocation : clé révoquée refusée, clé valide acceptée, l\'intégrité du .mar d\'origine reste vérifiable', async () => {
  const file = await exp([K[0]]);
  const { text, record } = marRevoke('', marKeyFingerprint(K[0].publicKey), AUTH.privateKey, { reason: 'clé perdue', now: new Date('2026-12-16T00:00:00Z') });
  assert.equal(record.seq, 0);
  const rev = marParseRevocations(text, AUTH.publicKey);
  const refused = marVerifyFile(file, {}, { revoked: rev.revoked });
  assert.equal(refused.ok, false); if (!refused.ok) assert.match(refused.error, /révoquée.*pas altéré/);
  assert.equal(marVerifyFile(file).ok, true, 'sans révocation, le fichier se vérifie comme avant');
  const other = await exp([K[1]]);
  assert.equal(marVerifyFile(other, {}, { revoked: rev.revoked, trustedPublicKey: K[1].publicKey }).ok, true, 'clé non révoquée');
  // k-of-n : la signature révoquée ne compte plus
  const two = await exp([K[0], K[1]]);
  assert.equal(marVerifyFile(two, {}, { revoked: rev.revoked, trustedPublicKeys: pubs([0, 1]), threshold: 2 }).ok, false);
  assert.equal(marVerifyFile(two, {}, { revoked: rev.revoked, trustedPublicKeys: pubs([0, 1]), threshold: 1 }).ok, true);
  // fichier non signé : la révocation ne le concerne pas
  assert.equal(marVerifyFile(await exp([]), {}, { revoked: rev.revoked }).ok, true);
});

test('journal de révocation : chaîné, signé, mauvaise autorité / ligne modifiée / ligne retirée au milieu / doublon refusés', () => {
  let t = '';
  for (const i of [0, 1, 2]) t = marRevoke(t, marKeyFingerprint(K[i].publicKey), AUTH.privateKey).text;
  const p = marParseRevocations(t, AUTH.publicKey);
  assert.equal(p.records.length, 3); assert.equal(p.revoked.size, 3);
  assert.throws(() => marParseRevocations(t, K[0].publicKey), /autorité/);
  assert.throws(() => marParseRevocations(t, ''), /obligatoire/);
  const lines = t.trim().split('\n');
  assert.throws(() => marParseRevocations(lines.map((l, i) => (i === 1 ? l.replace(/"reason"|"revokedAt":"[^"]+"/, '"revokedAt":"2000-01-01T00:00:00.000Z"') : l)).join('\n'), AUTH.publicKey), /altéré|invalide/);
  assert.throws(() => marParseRevocations([lines[0], lines[2]].join('\n'), AUTH.publicKey), /chaîne rompue/);
  assert.throws(() => marRevoke(t, marKeyFingerprint(K[0].publicKey), AUTH.privateKey), /déjà révoquée/);
  assert.throws(() => marRevoke(t, 'zz', AUTH.privateKey), /invalide/);
  // une révocation forgée par quelqu'un d'autre (clé différente) est refusée même si elle est bien formée
  const forged = marRevoke('', marKeyFingerprint(K[3].publicKey), K[2].privateKey).text;
  assert.throws(() => marParseRevocations(forged, AUTH.publicKey), /autorité/);
  // limite documentée : retirer la DERNIÈRE ligne ne se voit pas (d'où la tête à conserver ailleurs)
  assert.equal(marParseRevocations(lines.slice(0, 2).join('\n'), AUTH.publicKey).records.length, 2);
});

test('CLI : export --sign-key ×2, verify --trusted-key ×3 --threshold 2, revoke puis verify --revocations', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-')); const out: string[] = [];
  const io = { cwd: dir, out: (s: string) => out.push(s), err: (s: string) => out.push(s), env: {} } as unknown as Parameters<typeof main>[1];
  for (const n of ['a', 'b', 'c', 'auth']) assert.equal(await main(['keygen', '--out', n], io), 0);
  fs.writeFileSync(path.join(dir, 'x.txt'), 'acte'); assert.equal(await main(['ingest', 'x.txt', '--dir', 's'], io), 0);
  assert.equal(await main(['export', '--all', '-y', '--no-media', '--dir', 's', '--sign-key', 'a.key', '--sign-key', 'b.key', '-o', 'two.mar'], io), 0);
  assert.equal(await main(['export', '--all', '-y', '--no-media', '--dir', 's', '--sign-key', 'a.key', '-o', 'one.mar'], io), 0);
  const trust = ['--trusted-key', 'a.pub', '--trusted-key', 'b.pub', '--trusted-key', 'c.pub'];
  assert.equal(await main(['verify', 'two.mar', ...trust, '--threshold', '2'], io), 0);
  assert.equal(await main(['verify', 'one.mar', ...trust, '--threshold', '2'], io), 1);
  assert.equal(await main(['verify', 'two.mar', '--trusted-key', 'a.pub', '--threshold', '2'], io), 2, 'seuil > nombre de clés');
  const fp = marKeyFingerprint(fs.readFileSync(path.join(dir, 'a.pub'), 'utf8').trim());
  assert.equal(await main(['revoke', 'a.pub', '--authority-key', 'auth.key', '--reason', 'perdue'], io), 0);
  assert.equal(await main(['revoke', fp, '--authority-key', 'auth.key'], io), 1, 'déjà révoquée');
  assert.equal(await main(['verify', 'one.mar', '--revocations', 'mar.revocations', '--authority', 'auth.pub'], io), 1);
  assert.equal(await main(['verify', 'one.mar', '--revocations', 'mar.revocations'], io), 2, 'autorité obligatoire');
  assert.equal(await main(['verify', 'one.mar'], io), 0, 'intégrité intacte sans révocation');
  assert.equal(await main(['verify', 'two.mar', '--trusted-key', 'a.pub', '--trusted-key', 'b.pub', '--threshold', '1', '--revocations', 'mar.revocations', '--authority', 'auth.pub'], io), 0, 'b signe encore');
});
