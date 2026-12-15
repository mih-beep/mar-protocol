import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  MARContentStore, MAROpenAIProxy, MARTurnLog, marExportFile, marReadFile, marBuildAudit, marWriteAudit, marVerifyAudit, marReadTurnDir, marCanon, marGenerateSigningKeys,
  marVerifyTurnRecords, marRedactBinary, marCli, MARDiskStore, type MAR_RAG_Interface, type MARCliIO, type MARTurnRecord
} from '../src/index.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mar-audit-'));
async function fakeOpenAI(answers: (n: number) => unknown) {
  let n = 0;
  const server = http.createServer((req, res) => { req.resume(); req.on('end', () => { n++; res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(answers(n))); }); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, close: () => { server.closeAllConnections(); return new Promise<void>((r) => server.close(() => r())); } };
}
const text = (t: string) => ({ choices: [{ index: 0, message: { role: 'assistant', content: t }, finish_reason: 'stop' }] });
const KEY = marGenerateSigningKeys();

/** Une vraie conversation à travers le proxy : prompt système, RAG, un appel d'outil, journal des tours. */
async function session(rag?: MAR_RAG_Interface) {
  const store = new MARContentStore();
  const log = new MARTurnLog();
  const up = await fakeOpenAI((n) => (n === 3 ? { choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'meteo', arguments: '{"ville":"Paris"}' } }] }, finish_reason: 'tool_calls' }] } : text(`réponse ${n}`)));
  const proxy = new MAROpenAIProxy({ store, upstreamUrl: up.url, turnLog: log, rag, onWarning: () => {} });
  const { url } = await proxy.listen(0);
  const ask = (q: string, extra: Record<string, unknown> = {}) => fetch(url + '/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'gpt-test', messages: [{ role: 'system', content: 'Tu es un assistant prudent.' }, { role: 'user', content: q }], ...extra }) }).then((r) => r.json());
  await ask('Bonjour'); await ask('Quel est mon code ?'); await ask('Quel temps à Paris ?', { tools: [{ type: 'function', function: { name: 'meteo' } }] }); await ask('Merci');
  await proxy.close(); await up.close();
  return { store, log };
}

test('journal des tours : chaîné, lié au checkpoint, entrée effective et sortie enregistrées', async () => {
  const { store, log } = await session();
  const recs = log.list('default');
  assert.equal(recs.length, 4);
  assert.deepEqual(recs.map((r) => r.sealed), [true, true, false, true]);
  assert.equal(log.verify('default').ok, true);
  assert.equal(recs[0].model, 'gpt-test');
  assert.equal(recs[1].input.system && JSON.stringify(recs[1].input.system).includes('assistant prudent'), true);
  assert.deepEqual(recs[1].input.context.map((m) => [m.origin, m.role, m.content]), [['recent', 'user', 'Bonjour'], ['recent', 'assistant', 'réponse 1']]);
  assert.equal(recs[1].checkpointHash, store.headOf('default') ? recs[1].checkpointHash : null);
  assert.equal((recs[2].output.toolCalls[0] as any).function.name, 'meteo');
  // modifier une entrée, en supprimer une, ou les réordonner rompt la chaîne
  const edited = structuredClone(recs); edited[1].output.text = 'autre chose';
  assert.equal(marVerifyTurnRecords('default', edited).ok, false);
  assert.equal(marVerifyTurnRecords('default', [recs[0], recs[2], recs[3]]).ok, false);
  assert.equal(marVerifyTurnRecords('default', [recs[1], recs[0], recs[2], recs[3]]).ok, false);
  assert.equal(marRedactBinary({ d: 'A'.repeat(5000) }) instanceof Object && JSON.stringify(marRedactBinary({ d: 'A'.repeat(5000) })).includes('binaire sha256='), true);
});

test('Glass Box : le dossier d\'audit montre l\'entrée effective, la sortie, les preuves ; vérifiable et reproductible', async () => {
  const { store, log } = await session();
  const { bytes } = await marExportFile(store, { sessions: ['default'], now: new Date('2026-12-14T10:00:00Z') });
  const content = marReadFile(bytes);
  const turns = new Map([['default', log.list('default')]]);
  const a = marBuildAudit(content, bytes, turns, { signingKey: KEY.privateKey, fileName: 'memoire.mar' });
  assert.equal(a.summary.rejected, 0); assert.equal(a.summary.journaled, 3); assert.equal(a.summary.turns, 3);
  const md = a.files.get('session-default.md')!;
  for (const s of ['Tu es un assistant prudent.', 'Quel est mon code ?', 'réponse 2', 'Vérifié / Intègre', 'Entrée effective envoyée au modèle', 'Sortie effective', 'gpt-test', 'meteo']) assert.ok(md.includes(s), `manque : ${s}`);
  assert.match(a.files.get('index.md')!, /Résultat de vérification : Vérifié \/ Intègre/);
  assert.match(a.files.get('index.md')!, /Ce que cet audit prouve, et ne prouve pas/);
  const again = marBuildAudit(content, bytes, turns, { signingKey: KEY.privateKey, fileName: 'memoire.mar' });
  assert.equal(again.manifestText.includes('"seal"'), true);
  for (const [k, v] of a.files) assert.equal(again.files.get(k), v, 'déterministe : ' + k);
  const dir = path.join(tmp(), 'memoire.audit'); marWriteAudit(dir, a);
  const ok = marVerifyAudit(dir, bytes, { trustedPublicKey: KEY.publicKey });
  assert.ok(ok.ok, JSON.stringify(ok)); if (ok.ok) assert.equal(ok.signature, 'trusted');
  assert.deepEqual(marReadTurnDir(path.join(dir, 'turns')).get('default')!.map((r) => r.recordHash), log.list('default').map((r) => r.recordHash));
});

test('Glass Box : toute retouche du dossier est détectée, même avec un manifeste réécrit ; mauvais .mar, mauvaise clé refusés', async () => {
  const { store, log } = await session();
  const { bytes } = await marExportFile(store, { sessions: ['default'] });
  const a = marBuildAudit(marReadFile(bytes), bytes, new Map([['default', log.list('default')]]));
  const mk = () => { const d = path.join(tmp(), 'x.audit'); marWriteAudit(d, a); return d; };
  assert.ok(marVerifyAudit(mk(), bytes).ok);
  // 1. retouche d'un fichier markdown
  let d = mk(); fs.appendFileSync(path.join(d, 'session-default.md'), '\nUne ligne ajoutée.');
  assert.match((marVerifyAudit(d, bytes) as any).error, /modifié/);
  // 2. retouche + manifeste recalculé (non signé, donc réécrivable) : la régénération depuis le .mar le démasque
  d = mk();
  const f = path.join(d, 'session-default.md'); const edited = fs.readFileSync(f, 'utf8').replace('réponse 2', 'réponse 9'); fs.writeFileSync(f, edited);
  const m = JSON.parse(fs.readFileSync(path.join(d, 'audit.manifest.json'), 'utf8'));
  m.files['session-default.md'] = (await import('node:crypto')).createHash('sha256').update(edited).digest('hex');
  fs.writeFileSync(path.join(d, 'audit.manifest.json'), JSON.stringify(m, null, 2) + '\n');
  assert.equal(marVerifyAudit(d, bytes).ok, false);
  // 3. fichier en trop
  d = mk(); fs.writeFileSync(path.join(d, 'intrus.md'), 'x'); assert.match((marVerifyAudit(d, bytes) as any).error, /non déclaré/);
  // 4. autre .mar
  const other = new MARContentStore(); const o = await marExportFile(other.tabs().length ? other : (await session()).store, { sessions: ['default'] });
  assert.match((marVerifyAudit(mk(), o.bytes) as any).error, /ne correspond pas à ce fichier/);
  // 5. signature : audit signé exigé
  assert.equal(marVerifyAudit(mk(), bytes, { requireSignature: true }).ok, false);
});

test('Glass Box : un journal réécrit avec toutes ses empreintes recalculées est rejeté, car la question et la réponse scellées ne concordent plus', async () => {
  const { store, log } = await session();
  const { bytes } = await marExportFile(store, { sessions: ['default'] });
  const recs = log.list('default').map((r) => structuredClone(r)) as MARTurnRecord[];
  // l'attaquant change la réponse enregistrée du tour 2 et refait toute la chaîne
  const { marInputHash, marOutputHash } = await import('../src/index.js');
  const { createHash } = await import('node:crypto'); const sha = (s: string) => createHash('sha256').update(s).digest('hex');
  let prev = '0'.repeat(64);
  for (const r of recs) {
    if (r.seq === 1) r.output.text = 'réponse falsifiée';
    r.prev = prev; r.inputHash = marInputHash(r.input, r.dialect); r.outputHash = marOutputHash(r.output);
    const { recordHash: _h, ...rest } = r; r.recordHash = sha(marCanon(rest)); prev = r.recordHash;
  }
  assert.equal(marVerifyTurnRecords('default', recs).ok, true, 'la chaîne est cohérente en elle-même');
  const a = marBuildAudit(marReadFile(bytes), bytes, new Map([['default', recs]]));
  assert.equal(a.summary.rejected, 1);
  assert.match(a.files.get('session-default.md')!, /Rejeté \/ Altéré/);
  assert.match(a.files.get('session-default.md')!, /ne correspond pas au contenu scellé/);
  const d = path.join(tmp(), 'f.audit'); marWriteAudit(d, a);
  assert.equal(marVerifyAudit(d, bytes).ok, false);
});

test('Glass Box : sans journal, l\'audit reste vrai pour ce qui est scellé et dit ce qui manque ; RAG : passages vérifiés dans le contenu scellé', async () => {
  const { store } = await session();
  const { bytes } = await marExportFile(store, { sessions: ['default'] });
  const a = marBuildAudit(marReadFile(bytes), bytes);
  assert.equal(a.summary.journaled, 0);
  assert.match(a.files.get('session-default.md')!, /entrée non journalisée/);
  assert.match(a.files.get('index.md')!, /Vérifié \/ Intègre/);

  // avec un RAG qui remonte un vieux message : retrouvé dans le contenu scellé
  const store2 = new MARContentStore(); const log2 = new MARTurnLog();
  const up = await fakeOpenAI((n) => text(`r${n}`));
  const rag: MAR_RAG_Interface = { async search(_q, _max, ctx) { const items = (await import('../src/index.js')).sealedItems(ctx!.store, ctx!.tabId); return items.slice(0, 1).map((i) => ({ text: i.text, role: i.role, ref: i.ref })); } };
  const proxy = new MAROpenAIProxy({ store: store2, upstreamUrl: up.url, turnLog: log2, rag, windowSize: 1000, promptCache: { share: 0.2 }, onWarning: () => {} });
  const { url } = await proxy.listen(0);
  for (let i = 0; i < 16; i++) await fetch(url + '/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: `question numéro ${i} ` + 'blabla '.repeat(30) }] }) });
  await proxy.close(); await up.close();
  const exp2 = await marExportFile(store2, { sessions: ['default'] });
  const a2 = marBuildAudit(marReadFile(exp2.bytes), exp2.bytes, new Map([['default', log2.list('default')]]));
  assert.equal(a2.summary.rejected, 0);
  assert.ok(log2.list('default').some((r) => r.input.context.some((m) => m.origin === 'rag')), 'un passage du RAG a bien été injecté');
  assert.match(a2.files.get('session-default.md')!, /Sélection du RAG/);
});

test('CLI : proxy-journal → export --with-audit --anchor --sign-key → audit --verify', async () => {
  const dir = tmp();
  const store = new MARDiskStore({ dir: path.join(dir, '.mar') });
  const log = new MARTurnLog(path.join(dir, '.mar', 'turns'));
  const up = await fakeOpenAI((n) => text(`réponse ${n}`));
  const proxy = new MAROpenAIProxy({ store, upstreamUrl: up.url, turnLog: log, onWarning: () => {} });
  const { url } = await proxy.listen(0);
  for (const q of ['un', 'deux']) await fetch(url + '/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: q }] }) });
  await proxy.close(); await up.close();
  const out: string[] = []; const err: string[] = [];
  const io: MARCliIO = { out: (t) => void out.push(t), err: (t) => void err.push(t), env: {}, cwd: dir };
  const run = async (...a: string[]) => { out.length = 0; err.length = 0; return { code: await marCli(a, io), out: out.join(''), err: err.join('') }; };
  assert.equal((await run('keygen', '--out', 'k')).code, 0);
  const e = await run('export', '--yes', '--sign-key', 'k.key', '--with-audit', '--anchor', '-o', 'memoire.mar');
  assert.equal(e.code, 0, e.err); assert.match(e.out, /audit :/);
  assert.ok(fs.existsSync(path.join(dir, 'memoire.audit', 'index.md')) && fs.existsSync(path.join(dir, 'memoire.anchor')));
  assert.ok(JSON.parse(fs.readFileSync(path.join(dir, 'memoire.anchor'), 'utf8')).audit.manifestSha256);
  const v = await run('audit', 'memoire.mar', '--verify', 'memoire.audit', '--trusted-key', 'k.pub');
  assert.equal(v.code, 0, v.err); assert.match(v.out, /Audit conforme/);
  fs.appendFileSync(path.join(dir, 'memoire.audit', 'index.md'), 'x');
  assert.equal((await run('audit', 'memoire.mar', '--verify', 'memoire.audit')).code, 1);
  const gen = await run('audit', 'memoire.mar', '--out', 'autre.audit');
  assert.equal(gen.code, 0, gen.err);
});
