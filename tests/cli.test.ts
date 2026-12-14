import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { marCli, MARAgent, MARDiskStore, MARMediaStore, marMediaMessage, marSyncTab, type MARCliIO } from '../src/index.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mar-cli-'));
function run(argv: string[], cwd: string, extra: Partial<MARCliIO> = {}) {
  let out = ''; let err = '';
  const io: MARCliIO = { out: (t) => { out += t; }, err: (t) => { err += t; }, env: {}, cwd, ...extra };
  return marCli(argv, io).then((code) => ({ code, out, err }));
}
function fill(dir: string, tab: string, messages: number, refs: ReturnType<MARMediaStore['put']>[] = [], tag = tab) {
  const store = new MARDiskStore({ dir, durable: false });
  const agent = new MARAgent({ onSeal: store.onSeal });
  marSyncTab(agent, store, tab);
  for (let i = 0; i < messages; i += 2) {
    agent.addMessage(tab, JSON.stringify({ role: 'user', content: `${tag} q${i}` }));
    agent.addMessage(tab, refs[i / 2] ? marMediaMessage('assistant', `${tag} r${i}`, [refs[i / 2]]) : JSON.stringify({ role: 'assistant', content: `${tag} r${i}` }));
    agent.createMemoryCheckpoint(tab, `${tab} ${i}`);
  }
}

test('cli : aide, version, commande inconnue, mauvaise utilisation', async () => {
  const cwd = tmp();
  const h = await run(['--help'], cwd); assert.equal(h.code, 0); assert.match(h.out, /mar chat|chat {17}/); for (const c of ['proxy', 'ingest', 'export', 'import', 'verify']) assert.match(h.out, new RegExp(c));
  for (const c of ['chat', 'proxy', 'ingest', 'export', 'import', 'verify']) { const r = await run([c, '--help'], cwd); assert.equal(r.code, 0); assert.match(r.out, new RegExp(`mar ${c}`)); }
  assert.match((await run(['--version'], cwd)).out, /^\d+\.\d+\.\d+/);
  const bad = await run(['nimporte'], cwd); assert.equal(bad.code, 2); assert.match(bad.err, /commande inconnue/);
  assert.equal((await run([], cwd)).code, 2);
  assert.equal((await run(['verify', '--zzz', 'x'], cwd)).code, 2);
  assert.equal((await run(['export', '--media', '--no-media'], cwd)).code, 2);
});

test('cli : 3 sessions de 50 messages → mar export --all → .mar de 150 messages → mar verify OK', async () => {
  const cwd = tmp(); const dir = path.join(cwd, '.mar');
  for (const t of ['alpha', 'beta', 'gamma']) fill(dir, t, 50);
  const ex = await run(['export', '--all', '--yes', '--output', 'Bureau/tout.mar'], cwd);
  assert.equal(ex.code, 0, ex.err); assert.match(ex.out, /3 sessions, 150 messages/);
  const file = path.join(cwd, 'Bureau', 'tout.mar');
  const v = await run(['verify', file], cwd);
  assert.equal(v.code, 0, v.err); assert.match(v.out, /Fichier intact : 3 sessions, 150 messages/);
  assert.equal(fs.readFileSync(file).subarray(0, 2).toString(), 'PK');
  const local = await run(['verify'], cwd); assert.equal(local.code, 0); assert.match(local.out, /✓ alpha/);
});

test('cli : nom par défaut <agent>-<date>.mar ; sans --all seule la session demandée est exportée', async () => {
  const cwd = tmp(); const dir = path.join(cwd, '.mar'); fill(dir, 'default', 4); fill(dir, 'autre', 4);
  const r = await run(['export', '--agent', 'Mon Assistant', '--yes'], cwd);
  assert.equal(r.code, 0, r.err);
  const name = fs.readdirSync(cwd).find((f) => f !== '.mar' && f.endsWith('.mar'))!;
  assert.match(name, /^Mon-Assistant-\d{4}-\d{2}-\d{2}\.mar$/);
  assert.match(r.out, /1 session, 4 messages/);
});

test('cli : un octet modifié → mar import refuse et ne touche pas au store', async () => {
  const cwd = tmp(); const dir = path.join(cwd, '.mar'); fill(dir, 'a', 10);
  await run(['export', '--session', 'a', '-o', 'a.mar', '--yes'], cwd);
  const bytes = fs.readFileSync(path.join(cwd, 'a.mar')); bytes[Math.floor(bytes.length / 2)] ^= 0x10;
  fs.writeFileSync(path.join(cwd, 'bad.mar'), bytes);
  const dest = tmp();
  const r = await run(['import', path.join(cwd, 'bad.mar')], dest);
  assert.equal(r.code, 1); assert.match(r.err, /altéré/);
  assert.equal(fs.existsSync(path.join(dest, '.mar', 'index.jsonl')) ? fs.readFileSync(path.join(dest, '.mar', 'index.jsonl'), 'utf8') : '', '');
  assert.equal((await run(['verify', path.join(cwd, 'bad.mar')], cwd)).code, 1);
});

test('cli : portabilité — supprimer le store local puis importer restaure les sessions avec les mêmes hashs', async () => {
  const pcA = tmp(); const dirA = path.join(pcA, '.mar');
  for (const t of ['alpha', 'beta', 'gamma']) fill(dirA, t, 50);
  const headsA = (() => { const s = new MARDiskStore({ dir: dirA }); return Object.fromEntries(s.tabs().map((t) => [t, s.headOf(t)!.hash])); })();
  await run(['export', '--all', '--yes', '-o', 'cle-usb.mar'], pcA);
  const pcB = tmp();
  fs.copyFileSync(path.join(pcA, 'cle-usb.mar'), path.join(pcB, 'cle-usb.mar'));
  const r = await run(['import', 'cle-usb.mar'], pcB);
  assert.equal(r.code, 0, r.err); assert.match(r.out, /3 sessions importées \(150 messages ajoutés\)/);
  const b = new MARDiskStore({ dir: path.join(pcB, '.mar') });
  assert.deepEqual(Object.fromEntries(b.tabs().map((t) => [t, b.headOf(t)!.hash])), headsA);
  const again = await run(['import', 'cle-usb.mar'], pcB);
  assert.match(again.out, /0 session importée \(0 message ajouté\)/);
});

test('cli : --no-media = empreintes seulement ; à l\'import « 3 médias manquants », code 0', async () => {
  const pcA = tmp(); const dirA = path.join(pcA, '.mar');
  const media = new MARMediaStore(path.join(dirA, 'media'));
  const refs = [1, 2, 3].map((n) => media.put(Buffer.from(`image-${n}-`.repeat(200)), { mime: 'image/png', name: `i${n}.png` }));
  fill(dirA, 'photos', 6, refs);
  const light = await run(['export', '--no-media', '-o', 'light.mar'], pcA); // session par défaut : « default »
  assert.equal(light.code, 1); // la session par défaut n'existe pas
  const l = await run(['export', '--session', 'photos', '--no-media', '-o', 'light.mar'], pcA);
  const h = await run(['export', '--session', 'photos', '--media', '-o', 'heavy.mar'], pcA);
  assert.equal(l.code, 0, l.err); assert.match(l.out, /0 inclus, 3 en empreinte seulement/); assert.match(h.out, /3 inclus/);
  assert.ok(fs.statSync(path.join(pcA, 'light.mar')).size < fs.statSync(path.join(pcA, 'heavy.mar')).size);
  const pcB = tmp(); fs.copyFileSync(path.join(pcA, 'light.mar'), path.join(pcB, 'light.mar')); fs.copyFileSync(path.join(pcA, 'heavy.mar'), path.join(pcB, 'heavy.mar'));
  const r = await run(['import', 'light.mar'], pcB);
  assert.equal(r.code, 0, r.err); assert.match(r.out, /3 médias manquants/);
  const r2 = await run(['import', 'heavy.mar'], pcB); // même session : déjà à jour, mais les médias du fichier sont extraits
  assert.equal(r2.code, 0); assert.doesNotMatch(r2.out, /manquant/);
  assert.ok(new MARMediaStore(path.join(pcB, '.mar', 'media')).has(refs[0].sha256));
});

test('cli : conflit — annulation par défaut (code 1, rien n\'est écrit) ; --on-conflict keep garde la version locale et importe le reste', async () => {
  const a = tmp(); const b = tmp();
  fill(path.join(a, '.mar'), 'x', 4, [], 'version-A'); fill(path.join(a, '.mar'), 'neuf', 2);
  fill(path.join(b, '.mar'), 'x', 4, [], 'version-B');
  await run(['export', '--all', '--yes', '-o', 'a.mar'], a);
  fs.copyFileSync(path.join(a, 'a.mar'), path.join(b, 'a.mar'));
  const headsOf = () => { const s = new MARDiskStore({ dir: path.join(b, '.mar') }); return Object.fromEntries(s.tabs().sort().map((t) => [t, s.headOf(t)!.hash])); };
  const before = headsOf();
  const r = await run(['import', 'a.mar'], b);
  assert.equal(r.code, 1); assert.match(r.err, /existe déjà ici avec un historique différent/);
  assert.deepEqual(headsOf(), before);
  const k = await run(['import', 'a.mar', '--on-conflict', 'keep'], b);
  assert.equal(k.code, 0, k.err); assert.match(k.out, /x : conflit : votre version locale conservée/); assert.match(k.out, /neuf : ajoutée/);
  assert.equal(headsOf().x, before.x); assert.ok(headsOf().neuf);
  // interactif : la réponse « o » garde la version locale
  const asked: string[] = [];
  const c = tmp(); fill(path.join(c, '.mar'), 'x', 4, [], 'version-C'); fs.copyFileSync(path.join(a, 'a.mar'), path.join(c, 'a.mar'));
  const i = await run(['import', 'a.mar'], c, { ask: async (q) => { asked.push(q); return 'o'; } });
  assert.equal(i.code, 0, i.err); assert.equal(asked.length, 1); assert.match(asked[0], /« x »/);
});

test('cli : ingest scelle un document, export/import le transporte, la bibliothèque est retrouvée', async () => {
  const cwd = tmp(); fs.writeFileSync(path.join(cwd, 'notes.txt'), Array.from({ length: 40 }, (_, i) => `Paragraphe ${i}. ${'Le renard brun saute. '.repeat(10)}`).join('\n\n'));
  const r = await run(['ingest', 'notes.txt', 'absent.txt'], cwd);
  assert.equal(r.code, 1); assert.match(r.out, /✓ notes.txt : \d+ passages/); assert.match(r.err, /absent\.txt/);
  assert.match((await run(['ingest', 'notes.txt'], cwd)).out, /déjà scellé/);
  assert.equal((await run(['ingest'], cwd)).code, 2);
  await run(['export', '--all', '--yes', '-o', 'lib.mar'], cwd);
  const other = tmp(); fs.copyFileSync(path.join(cwd, 'lib.mar'), path.join(other, 'lib.mar'));
  assert.match((await run(['import', 'lib.mar'], other)).out, /lib-default : ajoutée/);
});

test('cli : chat — messages en arguments, modèle obligatoire, mémoire conservée sur disque', async () => {
  const cwd = tmp(); const sent: unknown[] = [];
  const fakeFetch = (async (_u: unknown, init: RequestInit) => { const b = JSON.parse(String(init.body)); sent.push(b.messages); return new Response(JSON.stringify({ message: { role: 'assistant', content: `ok ${sent.length}` } })); }) as typeof fetch;
  assert.equal((await run(['chat', 'salut'], cwd, { fetch: fakeFetch })).code, 2);
  const r = await run(['chat', '--model', 'm', '--no-rag', 'Mon code est 4242', 'Quel code ?'], cwd, { fetch: fakeFetch });
  assert.equal(r.code, 0, r.err); assert.equal(r.out, 'ok 1\nok 2\n');
  const again = await run(['chat', '--model', 'm', '--no-rag', 'Encore'], cwd, { fetch: fakeFetch });
  assert.equal(again.code, 0);
  assert.ok(JSON.stringify(sent.at(-1)).includes('4242'), 'la mémoire doit survivre au redémarrage');
});

test('cli : proxy démarre, relaie, s\'arrête sur signal ; la clé n\'est jamais lue en argument', async () => {
  const seen: { auth?: string }[] = [];
  const up = http.createServer((req, res) => { seen.push({ auth: req.headers.authorization }); req.resume(); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'salut' }, finish_reason: 'stop' }] })); }); });
  await new Promise<void>((r) => up.listen(0, '127.0.0.1', r));
  const upPort = (up.address() as { port: number }).port;
  const ac = new AbortController(); const cwd = tmp();
  let out = '';
  const done = marCli(['proxy', '--port', '0', '--upstream', `http://127.0.0.1:${upPort}/v1`, '--window-size', '1000', '--no-rag'], { out: (t) => { out += t; }, err: () => {}, env: { OPENAI_API_KEY: 'sk-test-123', MAR_ACCESS_TOKEN: 'jeton-local-0123456789' }, cwd, signal: ac.signal });
  await new Promise((r) => setTimeout(r, 400));
  // le port 0 n'est pas affiché dans l'URL : on retrouve le port réel via le message
  const m = /http:\/\/127\.0\.0\.1:(\d+)\/v1/.exec(out);
  assert.ok(m, out);
  if (Number(m[1]) !== 0) {
    const r = await fetch(`http://127.0.0.1:${m[1]}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer jeton-local-0123456789' }, body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'Bonjour' }] }) });
    assert.equal(r.status, 200);
    assert.equal(seen[0].auth, 'Bearer sk-test-123');
  }
  ac.abort();
  assert.equal(await done, 0);
  up.close(); up.closeAllConnections();
  assert.doesNotMatch(out, /sk-test-123/);
});
