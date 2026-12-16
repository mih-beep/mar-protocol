import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { MARContentStore } from '../src/content-store.js';
import { MARAgent } from '../src/adapters/mar-agent.js';
import { marExportFile } from '../src/mar-file.js';
import { marManifestDigest, marTsaRequest, marTsaStamp, marTsaVerify, MARTsaError } from '../src/tsa.js';
import { main } from '../src/cli.js';

const HAS_OPENSSL = spawnSync('openssl', ['version']).status === 0;
const opts = { skip: HAS_OPENSSL ? false : 'openssl absent : la TSA de test s\'appuie sur `openssl ts -reply`' };

/** TSA de test : `openssl ts -reply` (implémentation indépendante de la nôtre) derrière un petit serveur HTTP. */
function startTsa() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsa-'));
  const sh = (...a: string[]) => execFileSync('openssl', a, { cwd: dir, stdio: 'pipe' });
  sh('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'k.pem', '-out', 'c.pem', '-days', '30', '-subj', '/CN=MAR Test TSA', '-addext', 'extendedKeyUsage=critical,timeStamping');
  fs.writeFileSync(path.join(dir, 'serial'), '01\n');
  fs.writeFileSync(path.join(dir, 'ts.cnf'), `[tsa]\ndefault_tsa=t\n[t]\nserial=${dir}/serial\ncrypto_device=builtin\nsigner_digest=sha256\ndefault_policy=1.2.3.4.1\ndigests=sha256\naccuracy=secs:1\ntsa_name=no\nordering=no\ness_cert_id_alg=sha256\n`);
  let hits = 0;
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = []; req.on('data', (c) => chunks.push(c)); req.on('end', () => {
      hits++; fs.writeFileSync(path.join(dir, 'q.tsq'), Buffer.concat(chunks));
      try { sh('ts', '-reply', '-queryfile', 'q.tsq', '-inkey', 'k.pem', '-signer', 'c.pem', '-config', 'ts.cnf', '-out', 'r.tsr'); res.setHeader('content-type', 'application/timestamp-reply'); res.end(fs.readFileSync(path.join(dir, 'r.tsr'))); }
      catch { res.statusCode = 500; res.end(); }
    });
  });
  return new Promise<{ url: string; ca: string; close: () => void; hits: () => number; dir: string }>((r) => srv.listen(0, '127.0.0.1', () => r({ url: `http://127.0.0.1:${(srv.address() as { port: number }).port}/tsr`, ca: fs.readFileSync(path.join(dir, 'c.pem'), 'utf8'), close: () => srv.close(), hits: () => hits, dir })));
}

const mkMar = async () => {
  const store = new MARContentStore(); const a = new MARAgent({ onSeal: store.onSeal });
  a.addMessage('s', JSON.stringify({ role: 'user', content: 'bonjour' })); a.addMessage('s', JSON.stringify({ role: 'assistant', content: 'salut' })); a.createMemoryCheckpoint('s', 'x');
  return (await marExportFile(store, { sessions: 'all' })).bytes;
};

test('requête RFC 3161 : acceptée telle quelle par `openssl ts -query -text`', opts, () => {
  const { der } = marTsaRequest('ab'.repeat(32));
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'q-')), 'q.tsq'); fs.writeFileSync(f, der);
  const out = execFileSync('openssl', ['ts', '-query', '-in', f, '-text']).toString();
  assert.match(out, /Hash Algorithm: sha256/); assert.match(out, /ab ab ab ab/); assert.match(out, /Certificate required: yes/);
  assert.throws(() => marTsaRequest('zz'), MARTsaError);
});

test('aller-retour : un jeton émis par une vraie implémentation (openssl) est vérifié ; l\'empreinte est celle du manifeste', opts, async () => {
  const tsa = await startTsa();
  try {
    const mar = await mkMar();
    const { tsr, timestamp } = await marTsaStamp(mar, { url: tsa.url });
    assert.equal(timestamp.digestHex, marManifestDigest(mar)); assert.match(timestamp.genTime, /^\d{4}-\d\d-\d\dT/); assert.match(timestamp.signer, /MAR Test TSA/);
    assert.ok(Math.abs(Date.parse(timestamp.genTime) - Date.now()) < 120_000);
    assert.equal(marTsaVerify(tsr, { expectedDigestHex: marManifestDigest(mar), caPem: tsa.ca }).signerTrusted, true);
    // un autre .mar : le jeton ne lui correspond pas
    const other = await (async () => { const s = new MARContentStore(); const a = new MARAgent({ onSeal: s.onSeal }); a.addMessage('t', JSON.stringify({ role: 'user', content: 'autre' })); a.createMemoryCheckpoint('t', 'x'); return (await marExportFile(s, { sessions: 'all' })).bytes; })();
    assert.throws(() => marTsaVerify(tsr, { expectedDigestHex: marManifestDigest(other) }), /pas celle du manifeste/);
    // contre-vérification par openssl lui-même
    const d = tsa.dir; fs.writeFileSync(path.join(d, 'x.tsr'), tsr);
    const q = path.join(d, 'q.tsq');
    execFileSync('openssl', ['ts', '-verify', '-in', path.join(d, 'x.tsr'), '-queryfile', q, '-CAfile', path.join(d, 'c.pem')], { stdio: 'pipe' });
  } finally { tsa.close(); }
});

test('jeton altéré (chaque octet de la zone signée), mauvais nonce, mauvaise autorité, statut refusé', opts, async () => {
  const tsa = await startTsa();
  try {
    const mar = await mkMar(); const digest = marManifestDigest(mar);
    const { tsr } = await marTsaStamp(mar, { url: tsa.url });
    let rejected = 0, accepted = 0;
    for (let i = 0; i < tsr.length; i++) { const b = Buffer.from(tsr); b[i] ^= 1; try { marTsaVerify(b, { expectedDigestHex: digest }); accepted++; } catch { rejected++; } }
    // seuls des octets sans effet sur le sens (par ex. certificat embarqué non utilisé, signature du certificat) peuvent passer : on exige une très large majorité
    assert.ok(rejected / tsr.length > 0.6, `${rejected}/${tsr.length} rejetés (${accepted} acceptés)`);
    assert.throws(() => marTsaVerify(tsr, { expectedDigestHex: digest, expectedNonce: Buffer.from('0102030405060708', 'hex') }), /nonce/);
    const other = await startTsa();
    try { assert.throws(() => marTsaVerify(tsr, { expectedDigestHex: digest, caPem: other.ca }), /autorité/); } finally { other.close(); }
    const refused = Buffer.from('3005300302010 2'.replace(/ /g, ''), 'hex'); // PKIStatusInfo status=2 (rejection), pas de jeton
    assert.throws(() => marTsaVerify(refused, { expectedDigestHex: digest }), /refusé/);
    assert.throws(() => marTsaVerify(Buffer.from('pas du DER'), { expectedDigestHex: digest }), MARTsaError);
  } finally { tsa.close(); }
});

test('TSA injoignable ou en erreur : message clair, rien d\'écrit', async () => {
  const mar = await mkMar();
  await assert.rejects(marTsaStamp(mar, { url: 'http://127.0.0.1:1/x', timeoutMs: 2000 }), /injoignable/);
  const srv = http.createServer((_q, r) => { r.statusCode = 503; r.end(); });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  try { await assert.rejects(marTsaStamp(mar, { url: `http://127.0.0.1:${(srv.address() as { port: number }).port}` }), /HTTP 503/); } finally { srv.close(); }
});

test('CLI : anchor-tsa écrit <fichier>.tsr ; verify --tsa le vérifie et refuse un autre fichier', opts, async () => {
  const tsa = await startTsa();
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-')); const out: string[] = [];
    const io = { cwd: dir, out: (s: string) => out.push(s), err: (s: string) => out.push(s), env: { MAR_TSA_URL: tsa.url } } as unknown as Parameters<typeof main>[1];
    fs.writeFileSync(path.join(dir, 'a.mar'), await mkMar());
    assert.equal(await main(['anchor-tsa', 'a.mar'], io), 0);
    assert.ok(fs.existsSync(path.join(dir, 'a.mar.tsr'))); assert.match(out.join(''), /horodaté/);
    out.length = 0; assert.equal(await main(['verify', 'a.mar', '--tsa', 'a.mar.tsr', '--tsa-ca', path.join(tsa.dir, 'c.pem')], io), 0); assert.match(out.join(''), /TSA|horodat/i);
    const s = new MARContentStore(); const ag = new MARAgent({ onSeal: s.onSeal }); ag.addMessage('z', JSON.stringify({ role: 'user', content: 'autre' })); ag.createMemoryCheckpoint('z', 'x');
    fs.writeFileSync(path.join(dir, 'b.mar'), (await marExportFile(s, { sessions: 'all' })).bytes);
    assert.equal(await main(['verify', 'b.mar', '--tsa', 'a.mar.tsr'], io), 1);
    assert.equal(await main(['anchor-tsa', 'a.mar', '--url', 'http://127.0.0.1:1/x'], io), 1);
  } finally { tsa.close(); }
});
