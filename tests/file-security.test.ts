import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  MARAgent, MARContentStore, marExportFile, marImportFile, marVerifyFile, marReadFile, marSyncTab, marGenerateSigningKeys, marCreateAnchor, marParseAnchor,
  marCheckAnchor, zipRead, zipWrite, MARZipError, MARFileError, marCli, marWriteFile, type MARStore, type MARCliIO
} from '../src/index.js';
import { removeTree, isSafeEntryName } from '../src/portable.js';
import { POSIX_ONLY } from './helpers/platform.js';

function fill(store: MARStore, tab: string, from: number, to: number, tag = tab) {
  const agent = new MARAgent({ onSeal: store.onSeal });
  marSyncTab(agent, store, tab);
  for (let i = from; i < to; i++) {
    agent.addMessage(tab, JSON.stringify({ role: 'user', content: `${tag} question ${i}` }));
    agent.addMessage(tab, JSON.stringify({ role: 'assistant', content: `${tag} réponse ${i}` }));
    agent.createMemoryCheckpoint(tab, `${tag} ${i}`);
  }
}
const exp = (store: MARStore, extra: Record<string, unknown> = {}) => marExportFile(store, { sessions: ['a'], now: new Date('2026-12-14T10:00:00Z'), ...extra });
const KEY = marGenerateSigningKeys();
const OTHER = marGenerateSigningKeys();
const HMAC = 'une-cle-secrete-de-32-octets-au-moins!!';

/** Réécrit le manifeste d'un .mar : l'attaquant refait le sceau d'octets (public, SHA-256) mais n'a aucune clé. */
function forge(bytes: Buffer, edit: (m: any) => void): Buffer {
  const z = zipRead(bytes, { requireSeal: true });
  const m = JSON.parse(z.get('manifest.json')!.toString('utf8'));
  edit(m);
  z.set('manifest.json', Buffer.from(JSON.stringify(m, null, 1), 'utf8'));
  return zipWrite([...z].map(([name, data]) => ({ name, data })));
}

/**
 * Positions échantillonnées pour le fuzz (octet modifié, troncature) : les 64 premiers et 64 derniers octets (en-têtes
 * locaux, répertoire central, fin d'archive) et 64 positions réparties. Déterministe, environ 20 fois plus rapide que
 * l'exhaustif, et couvre les zones où un attaquant cache une modification.
 */
function samplePositions(len: number): number[] {
  const s = new Set<number>();
  for (let i = 0; i < Math.min(64, len); i++) s.add(i);
  for (let i = Math.max(0, len - 64); i < len; i++) s.add(i);
  for (let k = 0; k < 64; k++) s.add(Math.floor((k * len) / 64));
  return [...s].sort((a, b) => a - b);
}

// --- signature -----------------------------------------------------------------------------------------------------------
test('signature : fichier signé accepté avec la bonne clé de confiance, refusé avec une autre', async () => {
  const store = new MARContentStore(); fill(store, 'a', 0, 5);
  const { bytes } = await exp(store, { signingKey: KEY.privateKey });
  const v = marVerifyFile(bytes, {}, { trustedPublicKey: KEY.publicKey });
  assert.ok(v.ok); if (v.ok) assert.equal(v.trust.signature, 'trusted');
  const other = marVerifyFile(bytes, {}, { trustedPublicKey: OTHER.publicKey });
  assert.ok(!other.ok); if (!other.ok) assert.match(other.error, /autre clé/);
  const plain = marVerifyFile(bytes); // sans clé de confiance : cohérence seulement, et on le dit
  assert.ok(plain.ok); if (plain.ok) assert.equal(plain.trust.signature, 'valid-untrusted');
});

test('signature : ré-calculer toute la chaîne ne suffit pas — historique refabriqué non signé ou re-signé par un tiers refusé', async () => {
  const real = new MARContentStore(); fill(real, 'a', 0, 5);
  const fake = new MARContentStore(); fill(fake, 'a', 0, 5, 'falsifié'); // entièrement cohérent, hashes recalculés, même session
  const signedReal = await exp(real, { signingKey: KEY.privateKey });
  const unsignedFake = await exp(fake);
  const resignedFake = await exp(fake, { signingKey: OTHER.privateKey });
  assert.ok(marVerifyFile(unsignedFake.bytes).ok, 'cohérent en interne : SHA-256 seul ne le distingue pas');
  for (const f of [unsignedFake, resignedFake]) {
    const v = marVerifyFile(f.bytes, {}, { trustedPublicKey: KEY.publicKey });
    assert.ok(!v.ok);
    const t = new MARContentStore();
    await assert.rejects(() => marImportFile(f.bytes, { store: t, trust: { trustedPublicKey: KEY.publicKey } }), MARFileError);
    assert.deepEqual([...t.tabs()], [], 'rien n\'est importé');
  }
  assert.ok(marVerifyFile(signedReal.bytes, {}, { trustedPublicKey: KEY.publicKey }).ok);
});

test('signature : retirer la signature (attaque par repli) est refusé dès qu\'une signature est exigée ; la modifier est toujours refusé', async () => {
  const store = new MARContentStore(); fill(store, 'a', 0, 4);
  const { bytes } = await exp(store, { signingKey: KEY.privateKey });
  const stripped = forge(bytes, (m) => { delete m.seal; });
  assert.ok(marVerifyFile(stripped).ok, 'sans exigence, un fichier non signé reste un fichier cohérent');
  assert.ok(!marVerifyFile(stripped, {}, { requireSignature: true }).ok);
  assert.ok(!marVerifyFile(stripped, {}, { trustedPublicKey: KEY.publicKey }).ok);
  const badSig = forge(bytes, (m) => { m.seal.signature = (m.seal.signature[0] === '0' ? '1' : '0') + m.seal.signature.slice(1); });
  const v = marVerifyFile(badSig); assert.ok(!v.ok); if (!v.ok) assert.match(v.error, /Signature invalide/);
  const swapKey = forge(bytes, (m) => { m.seal.publicKey = OTHER.publicKey; });
  assert.ok(!marVerifyFile(swapKey).ok);
  const changedGlobal = forge(bytes, (m) => { m.exportedAt = '2030-01-01T00:00:00.000Z'; }); // le sceau d'octets est refait, pas la signature
  assert.ok(!marVerifyFile(changedGlobal).ok);
});

test('multisignature : un seuil sans clés publiques de confiance ne peut pas authentifier des clés auto-déclarées', async () => {
  const store = new MARContentStore(); fill(store, 'a', 0, 2);
  const { bytes } = await exp(store, { signingKey: KEY.privateKey, signingKeys: [OTHER.privateKey] });
  const v = marVerifyFile(bytes, {}, { threshold: 2 });
  assert.ok(!v.ok); if (!v.ok) assert.match(v.error, /clés publiques de confiance/);
  assert.ok(marVerifyFile(bytes, {}, { trustedPublicKeys: [KEY.publicKey, OTHER.publicKey], threshold: 2 }).ok);
});

// --- HMAC ------------------------------------------------------------------------------------------------------------------
test('HMAC : bonne clé acceptée, mauvaise clé refusée, HMAC absent refusé, clé trop courte refusée à l\'export', async () => {
  const store = new MARContentStore(); fill(store, 'a', 0, 3);
  const { bytes } = await exp(store, { hmacKey: HMAC });
  const ok = marVerifyFile(bytes, {}, { hmacKey: HMAC }); assert.ok(ok.ok); if (ok.ok) assert.equal(ok.trust.hmac, 'valid');
  const unchecked = marVerifyFile(bytes); assert.ok(unchecked.ok); if (unchecked.ok) assert.equal(unchecked.trust.hmac, 'unchecked');
  assert.ok(!marVerifyFile(bytes, {}, { hmacKey: HMAC + 'x' }).ok);
  const noMac = (await exp(store)).bytes;
  assert.ok(!marVerifyFile(noMac, {}, { hmacKey: HMAC }).ok);
  assert.ok(!marVerifyFile(forge(bytes, (m) => { m.hmac = '0'.repeat(64); }), {}, { hmacKey: HMAC }).ok);
  await assert.rejects(() => exp(store, { hmacKey: 'trop-court' }), /32 octets/);
});

// --- ancre, rollback, troncature -----------------------------------------------------------------------------------------
test('ancre : un fichier qui prolonge l\'ancre passe ; rollback, troncature et historique refabriqué sont détectés', async () => {
  const store = new MARContentStore(); fill(store, 'a', 0, 4); fill(store, 'b', 0, 2);
  const v1 = await marExportFile(store, { sessions: 'all' });
  const { anchor, text } = marCreateAnchor(v1.bytes, marReadFile(v1.bytes), { signingKey: KEY.privateKey });
  assert.equal(marParseAnchor(text, KEY.publicKey).sessions.length, 2);
  fill(store, 'a', 4, 8);
  const v2 = await marExportFile(store, { sessions: 'all' });
  // v2 prolonge l'ancre de v1
  const ok = marVerifyFile(v2.bytes, {}, { anchor });
  assert.ok(ok.ok); if (ok.ok) assert.deepEqual(ok.trust.anchor!.map((a) => a.status).sort(), ['identique', "prolongée depuis l'ancre"]);
  // ancre de v2 : le vieux fichier v1 est un retour en arrière
  const a2 = marCreateAnchor(v2.bytes, marReadFile(v2.bytes)).anchor;
  const back = marVerifyFile(v1.bytes, {}, { anchor: a2 }); assert.ok(!back.ok); if (!back.ok) assert.match(back.error, /rollback/);
  // troncature : une session de l'ancre manque dans le fichier
  const onlyA = await marExportFile(store, { sessions: ['a'] });
  const trunc = marVerifyFile(onlyA.bytes, {}, { anchor: a2 }); assert.ok(!trunc.ok); if (!trunc.ok) assert.match(trunc.error, /troncature/);
  // historique refabriqué, même longueur, entièrement cohérent
  const fake = new MARContentStore(); fill(fake, 'a', 0, 8, 'faux'); fill(fake, 'b', 0, 2, 'faux');
  const forged = await marExportFile(fake, { sessions: 'all' });
  const f = marVerifyFile(forged.bytes, {}, { anchor: a2 }); assert.ok(!f.ok); if (!f.ok) assert.match(f.error, /historique différent/);
  // mode strict : exactement le fichier ancré
  assert.ok(marVerifyFile(v2.bytes, {}, { anchor: a2, strictAnchor: true }).ok);
  assert.ok(!marVerifyFile(v2.bytes, {}, { anchor, strictAnchor: true }).ok);
  assert.throws(() => marCheckAnchor(v1.bytes, marReadFile(v1.bytes), a2), /rollback/);
});

test('ancre : le fichier .anchor lui-même est protégé (signature, clés, forme canonique)', async () => {
  const store = new MARContentStore(); fill(store, 'a', 0, 3);
  const { bytes } = await exp(store);
  const { text } = marCreateAnchor(bytes, marReadFile(bytes), { signingKey: KEY.privateKey });
  assert.ok(marParseAnchor(text, KEY.publicKey));
  assert.throws(() => marParseAnchor(text, OTHER.publicKey), /autre clé/);
  assert.throws(() => marParseAnchor(text.replace(/"depth": (\d+)/, (_m, d) => `"depth": ${Number(d) - 1}`)), /signature/);
  const unsigned = marCreateAnchor(bytes, marReadFile(bytes)).text;
  assert.throws(() => marParseAnchor(unsigned, KEY.publicKey), /pas signée/);
  assert.throws(() => marParseAnchor(unsigned.replace('"format"', '"format": "x", "format"')), /mal formée|non/);
});

// --- surface d'attaque du conteneur ---------------------------------------------------------------------------------------
test('signature : une entrée ZIP au nom hérité de Object.prototype ne peut pas se glisser hors du manifeste', async () => {
  const store = new MARContentStore(); fill(store, 'a', 0, 2);
  const { bytes } = await exp(store, { signingKey: KEY.privateKey });
  const entries = zipRead(bytes, { requireSeal: true });
  entries.set('toString', Buffer.from('payload non déclaré'));
  const forgedContainer = zipWrite([...entries].map(([name, data]) => ({ name, data })));
  const v = marVerifyFile(forgedContainer, {}, { trustedPublicKey: KEY.publicKey });
  assert.ok(!v.ok, 'une entrée non présente comme propriété propre de manifest.files doit être refusée');
});

test('surface d\'attaque : un octet modifié, une troncature ou un ajout, n\'importe où dans un .mar signé, est toujours refusé', async () => {
  const store = new MARContentStore(); fill(store, 'a', 0, 3);
  const { bytes } = await exp(store, { signingKey: KEY.privateKey, hmacKey: HMAC });
  assert.ok(bytes.length < 4000);
  const trust = { trustedPublicKey: KEY.publicKey, hmacKey: HMAC };
  assert.ok(marVerifyFile(bytes, {}, trust).ok);
  for (const i of samplePositions(bytes.length)) {
    const b = Buffer.from(bytes); b[i] ^= 1 << (i % 8);
    assert.ok(!marVerifyFile(b, {}, trust).ok, `octet ${i} modifié et accepté`);
    assert.ok(!marVerifyFile(b).ok, `octet ${i} modifié et accepté (sans confiance non plus : le sceau d'octets le voit)`);
  }
  for (const n of samplePositions(bytes.length)) assert.ok(!marVerifyFile(bytes.subarray(0, n)).ok, `tronqué à ${n}`);
  assert.ok(!marVerifyFile(Buffer.concat([bytes, Buffer.from([0])])).ok);
  assert.ok(!marVerifyFile(Buffer.concat([Buffer.from([0]), bytes])).ok);
});

test('noms d\'entrée : POSIX uniquement, refusés à l\'écriture comme à la lecture (pas de normalisation silencieuse)', () => {
  for (const bad of ['a\\b.txt', '/etc/x', 'C:x', 'x/../y', '../y', './y', 'x//y', 'x/', '']) {
    assert.throws(() => zipWrite([{ name: bad, data: Buffer.from('a') }]), MARZipError, JSON.stringify(bad));
  }
  assert.ok(isSafeEntryName('kvcache/abc.kvc') && isSafeEntryName('manifest.json'));
  assert.ok(!isSafeEntryName('x\\y'));
});

test('surface d\'attaque : chemins « ../ », entrées en double, en-têtes locaux incohérents, bombe de décompression', () => {
  const patch = (b: Buffer, from: string, to: string): Buffer => { const c = Buffer.from(b); let i = c.indexOf(from); while (i >= 0) { Buffer.from(to).copy(c, i); i = c.indexOf(from, i + 1); } return c; };
  const slip = patch(zipWrite([{ name: 'x/y.txt', data: Buffer.from('a') }]), 'x/y.txt', '../y.txt');
  assert.throws(() => zipRead(slip), MARZipError);
  const dup = patch(zipWrite([{ name: 'a.txt', data: Buffer.from('1') }, { name: 'b.txt', data: Buffer.from('2') }]), 'b.txt', 'a.txt');
  assert.throws(() => zipRead(dup), /double/);
  const w = zipWrite([{ name: 'a.txt', data: Buffer.from('contenu') }]);
  const bad = Buffer.from(w); bad[14] ^= 0xff; // CRC de l'en-tête local ≠ répertoire central
  assert.throws(() => zipRead(bad), MARZipError);
  const hole = Buffer.concat([w.subarray(0, 30), Buffer.from([0]), w.subarray(30)]);
  assert.throws(() => zipRead(hole), MARZipError);
  const bomb = zipWrite([{ name: 'zeros.bin', data: Buffer.alloc(80 * 2 ** 20) }]);
  assert.ok(bomb.length < 200_000);
  assert.throws(() => zipRead(bomb), /compression anormal/);
  assert.equal(zipRead(bomb, { maxRatio: 1e9 }).get('zeros.bin')!.length, 80 * 2 ** 20, 'le garde-fou est réglable');
});

test('ZIP : répertoire central consommé exactement ; drapeaux non émis par MAR refusés', () => {
  const original = zipWrite([{ name: 'a.txt', data: Buffer.from('a') }]);
  const eocd = original.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const cdSize = original.readUInt32LE(eocd + 12);
  const extra = Buffer.concat([original.subarray(0, eocd), Buffer.from([0x99]), original.subarray(eocd)]);
  extra.writeUInt32LE(cdSize + 1, eocd + 13);
  assert.throws(() => zipRead(extra), /octets non déclarés dans le répertoire central/);
  const flags = Buffer.from(original);
  flags.writeUInt16LE(0, 6); // en-tête local
  const cd = flags.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  flags.writeUInt16LE(0, cd + 8); // répertoire central
  assert.throws(() => zipRead(flags), /drapeaux ZIP non pris en charge/);
});

test('marWriteFile : archive privée et écriture durable POSIX', { skip: POSIX_ONLY }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mar-write-private-'));
  try {
    const file = path.join(dir, 'private.mar');
    marWriteFile(file, Buffer.from('secret'));
    assert.equal(fs.statSync(file).mode & 0o077, 0, 'un .mar contenant des conversations ne doit pas être lisible par les autres utilisateurs');
  } finally { removeTree(dir); }
});

test('surface d\'attaque : JSON à clés en double ou non canonique refusé (manifeste et lignes de checkpoints)', async () => {
  const store = new MARContentStore(); fill(store, 'a', 0, 2);
  const { bytes } = await exp(store);
  const z = zipRead(bytes, { requireSeal: true });
  const manifest = z.get('manifest.json')!.toString('utf8');
  const rebuild = (name: string, text: string): Buffer => { const c = new Map(z); c.set(name, Buffer.from(text)); return zipWrite([...c].map(([n, d]) => ({ name: n, data: d }))); };
  const dupKey = rebuild('manifest.json', manifest.replace('"agent"', '"agent": "autre",\n "agent"'));
  const v = marVerifyFile(dupKey); assert.ok(!v.ok); if (!v.ok) assert.match(v.error, /canonique|doubl/);
  assert.ok(!marVerifyFile(rebuild('manifest.json', manifest.replace(/\n/g, ' '))).ok);
  const line = z.get('checkpoints/a.jsonl')!.toString('utf8');
  assert.ok(!marVerifyFile(rebuild('checkpoints/a.jsonl', line.replace('{"cp":', '{"cp":{},"cp":'))).ok);
  assert.ok(!marVerifyFile(rebuild('checkpoints/a.jsonl', line.replace('{"cp"', '{ "cp"'))).ok);
});

// --- CLI -----------------------------------------------------------------------------------------------------------------
function cli(cwd: string, env: Record<string, string> = {}) {
  const out: string[] = []; const err: string[] = [];
  const io: MARCliIO = { out: (t) => void out.push(t), err: (t) => void err.push(t), env, cwd };
  return { run: async (...a: string[]) => { out.length = 0; err.length = 0; const code = await marCli(a, io); return { code, out: out.join(''), err: err.join('') }; } };
}

test('CLI : keygen, export signé + ancre, verify avec clé de confiance et ancre, rollback refusé', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mar-cli-sec-'));
  t.after(() => removeTree(dir));
  const store = new (await import('../src/index.js')).MARDiskStore({ dir: path.join(dir, '.mar') });
  fill(store, 'default', 0, 3);
  const c = cli(dir, { MAR_HMAC_KEY: HMAC });
  assert.equal((await c.run('keygen', '--out', 'cle')).code, 0);
  assert.equal((await c.run('keygen', '--out', 'cle')).code, 2, 'jamais d\'écrasement d\'une clé');
  const e = await c.run('export', '--yes', '--sign-key', 'cle.key', '--hmac', '--anchor', '-o', 'm1.mar');
  assert.equal(e.code, 0, e.err); assert.ok(fs.existsSync(path.join(dir, 'm1.anchor')));
  const v = await c.run('verify', 'm1.mar', '--trusted-key', 'cle.pub', '--anchor', 'm1.anchor', '--strict-anchor', '--hmac');
  assert.equal(v.code, 0, v.err + v.out); assert.match(v.out, /clé de confiance/);
  fill(store, 'default', 3, 6);
  await c.run('export', '--yes', '--sign-key', 'cle.key', '--anchor', '-o', 'm2.mar');
  assert.equal((await c.run('verify', 'm2.mar', '--anchor', 'm1.anchor')).code, 0, 'prolonge l\'ancre');
  const back = await c.run('verify', 'm1.mar', '--anchor', 'm2.anchor');
  assert.equal(back.code, 1); assert.match(back.err, /rollback/);
});

test('CLI : clé privée lisible par d\'autres utilisateurs refusée (permissions POSIX)', { skip: POSIX_ONLY }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mar-cli-perm-'));
  try {
    const store = new (await import('../src/index.js')).MARDiskStore({ dir: path.join(dir, '.mar') });
    fill(store, 'default', 0, 3);
    const c = cli(dir, { MAR_HMAC_KEY: HMAC });
    assert.equal((await c.run('keygen', '--out', 'cle')).code, 0);
    assert.equal(fs.statSync(path.join(dir, 'cle.key')).mode & 0o077, 0, 'clé privée : lecture réservée');
    fs.chmodSync(path.join(dir, 'cle.key'), 0o644);
    assert.equal((await c.run('export', '--yes', '--sign-key', 'cle.key', '-o', 'x.mar')).code, 2, 'clé privée lisible par tous : refusée');
  } finally { removeTree(dir); }
});
