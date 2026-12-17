import { removeTree } from '../src/portable.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import realFs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import type { AddressInfo } from 'node:net';
import { createApp } from '../app/server.js';

const H = { 'x-mar-app': '1' };
const listen = (s: http.Server) => new Promise<string>((r) => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));

/** Faux Ollama : /api/chat compte les messages ; blobs et création enregistrés. */
function fakeOllama() {
  const seen: { chat: { role: string; content: string }[][]; blobs: Map<string, number>; created: unknown[] } = { chat: [], blobs: new Map(), created: [] };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const json = (o: unknown, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (req.url === '/api/tags') return json({ models: [{ name: 'fake:latest', size: 1 }] });
      if (req.url === '/api/chat') {
        const msgs = JSON.parse(body.toString()).messages;
        seen.chat.push(msgs);
        return json({ message: { role: 'assistant', content: `reçu ${msgs.length}` }, prompt_eval_count: msgs.length * 5, eval_count: 3 });
      }
      const blob = /^\/api\/blobs\/(sha256:[0-9a-f]{64})$/.exec(req.url ?? '');
      if (blob && req.method === 'HEAD') { res.writeHead(seen.blobs.has(blob[1]) ? 200 : 404); return void res.end(); }
      if (blob && req.method === 'POST') { seen.blobs.set(blob[1], body.length); res.writeHead(201); return void res.end(); }
      if (req.url === '/api/create') { seen.created.push(JSON.parse(body.toString())); return json({ status: 'success' }); }
      json({ error: 'inconnu' }, 404);
    });
  });
  return { server, seen };
}

async function boot(dataDir: string, ollamaUrl: string) {
  const app = await createApp({ dataDir, ollamaUrl, windowSize: 4000, maxModelBytes: 1 << 20 });
  return { app, url: await listen(app) };
}
const post = (url: string, body: unknown, headers: Record<string, string> = H) =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

test('app : conversation scellée, persistée, reprise après redémarrage et revérifiée', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-app-'));
  const fo = fakeOllama(); const ollama = await listen(fo.server);
  let { app, url } = await boot(dir, ollama);
  try {
    assert.equal((await (await fetch(`${url}/api/status`)).json() as { ollama: boolean }).ollama, true);
    const t1 = await (await post(`${url}/api/chat`, { session: 'a1', model: 'fake', message: 'Mon code est 4242' })).json() as { depth: number; saved: boolean; text: string };
    assert.equal(t1.depth, 0); assert.equal(t1.saved, true); assert.equal(t1.text, 'reçu 1');
    app.close();
    ({ app, url } = await boot(dir, ollama)); // redémarrage : même dossier de données
    const h = await (await fetch(`${url}/api/sessions/a1`)).json() as { verified: boolean; messages: { role: string; content: string }[] };
    assert.equal(h.verified, true);
    assert.deepEqual(h.messages.map((m) => m.role), ['user', 'assistant']);
    await post(`${url}/api/chat`, { session: 'a1', model: 'fake', message: 'Quel est mon code ?' });
    const sent = fo.seen.chat[fo.seen.chat.length - 1];
    assert.ok(sent.some((m) => m.content === 'Mon code est 4242'), 'le modèle reçoit la mémoire relue depuis la chaîne');
    const list = await (await fetch(`${url}/api/sessions`)).json() as { sessions: { id: string; title: string; depth: number }[] };
    assert.deepEqual(list.sessions.map((s) => [s.id, s.title, s.depth]), [['a1', 'Mon code est 4242', 1]]);
  } finally { app.close(); fo.server.close(); removeTree(dir); }
});

test('app : fichier de sessions altéré => démarrage refusé, jamais d\'état douteux', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-app-'));
  const fo = fakeOllama(); const ollama = await listen(fo.server);
  const { app, url } = await boot(dir, ollama);
  await post(`${url}/api/chat`, { session: 'a1', model: 'fake', message: 'secret' });
  app.close();
  const f = path.join(dir, 'sessions.json');
  await fs.writeFile(f, (await fs.readFile(f, 'utf8')).replace('secret', 'SECRET'));
  await fs.rm(f + '.bak', { force: true });
  try { await assert.rejects(createApp({ dataDir: dir, ollamaUrl: ollama, windowSize: 4000, maxModelBytes: 1 << 20 })); }
  finally { fo.server.close(); removeTree(dir); }
});

test('app : un moteur en échec ne scelle rien', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-app-'));
  const { app, url } = await boot(dir, 'http://127.0.0.1:1'); // personne n'écoute
  try {
    const r = await post(`${url}/api/chat`, { session: 'a1', model: 'fake', message: 'bonjour' });
    assert.equal(r.status, 502);
    assert.deepEqual(((await (await fetch(`${url}/api/sessions`)).json()) as { sessions: unknown[] }).sessions, []);
  } finally { app.close(); removeTree(dir); }
});

test('app : protections locales (Host, en-tête, origine, identifiants, taille)', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-app-'));
  const { app, url } = await boot(dir, 'http://127.0.0.1:1');
  try {
    const port = new URL(url).port;
    const raw = (hostHeader: string) => new Promise<number>((resolve, reject) => {
      const rq = http.request({ host: '127.0.0.1', port, path: '/api/sessions', headers: { host: hostHeader } }, (rs) => { rs.resume(); resolve(rs.statusCode ?? 0); });
      rq.on('error', reject); rq.end();
    });
    assert.equal(await raw('evil.example.com'), 403); // DNS rebinding
    assert.equal(await raw(`localhost:${port}`), 200);
    assert.equal((await post(`${url}/api/chat`, { session: 'a', model: 'm', message: 'x' }, {})).status, 403); // sans x-mar-app
    assert.equal((await post(`${url}/api/chat`, { session: 'a', model: 'm', message: 'x' }, { ...H, origin: 'http://evil.example.com' })).status, 403);
    assert.equal((await post(`${url}/api/chat`, { session: '../etc', model: 'm', message: 'x' })).status, 400);
    assert.equal((await fetch(`${url}/api/sessions/..%2f..%2fpasswd`)).status, 400);
    assert.equal((await post(`${url}/api/chat`, { session: 'a', model: 'm', message: 'x'.repeat(100_001) })).status, 400);
  } finally { app.close(); removeTree(dir); }
});

test('app : téléversement GGUF vérifié, puis enregistrement dans Ollama', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-app-'));
  const fo = fakeOllama(); const ollama = await listen(fo.server);
  const { app, url } = await boot(dir, ollama);
  try {
    const gguf = Buffer.concat([Buffer.from('GGUF'), crypto.randomBytes(5000)]);
    const sha = crypto.createHash('sha256').update(gguf).digest('hex');
    const up = (name: string, body: Buffer, q = '') => fetch(`${url}/api/models/upload?name=${name}${q}`, { method: 'POST', headers: H, body: new Uint8Array(body) });

    assert.equal((await up('../evil.gguf', gguf)).status, 400);
    assert.equal((await up('notes.txt', gguf)).status, 400);
    assert.equal((await up('fake.gguf', Buffer.from('pas un gguf du tout'))).status, 400);
    assert.equal((await up('m.gguf', gguf, `&sha256=${'0'.repeat(64)}`)).status, 422);
    assert.equal((await fs.readdir(path.join(dir, 'models'))).filter((f) => f.endsWith('.part')).length, 0, 'aucun fichier partiel');
    assert.equal((await up('big.gguf', Buffer.concat([Buffer.from('GGUF'), Buffer.alloc((1 << 20) + 10)]))).status, 413);

    const ok = await up('tiny.gguf', gguf, `&sha256=${sha}`);
    assert.equal(ok.status, 201);
    assert.equal(((await ok.json()) as { sha256: string }).sha256, sha);
    assert.equal((await up('tiny.gguf', gguf)).status, 409);

    assert.equal((await post(`${url}/api/models/register`, { file: 'absent.gguf' })).status, 404);
    const reg = await post(`${url}/api/models/register`, { file: 'tiny.gguf' });
    assert.equal(reg.status, 200);
    assert.equal(fo.seen.blobs.get(`sha256:${sha}`), gguf.length);
    assert.deepEqual(fo.seen.created, [{ model: 'tiny', files: { 'tiny.gguf': `sha256:${sha}` }, stream: false }]);

    // le fichier change sur le disque : l'enregistrement est refusé
    await fs.appendFile(path.join(dir, 'models', 'tiny.gguf'), 'x');
    assert.equal((await post(`${url}/api/models/register`, { file: 'tiny.gguf', name: 'tiny2' })).status, 409);
    const list = await (await fetch(`${url}/api/models`)).json() as { uploaded: { file: string }[]; engine: { name: string }[] };
    assert.deepEqual(list.uploaded.map((u) => u.file), ['tiny.gguf']);
    assert.deepEqual(list.engine.map((e) => e.name), ['fake:latest']);
  } finally { app.close(); fo.server.close(); removeTree(dir); }
});

test('app : export .mar, vérification verte, puis rouge à la moindre altération', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-app-'));
  const fo = fakeOllama(); const ollama = await listen(fo.server);
  const { app, url } = await boot(dir, ollama);
  try {
    await post(`${url}/api/chat`, { session: 'e1', model: 'fake', message: 'Mon code est 4242' });
    await post(`${url}/api/chat`, { session: 'e1', model: 'fake', message: 'Merci' });
    assert.equal((await fetch(`${url}/api/sessions/nope/export`)).status, 404);

    const exp = await fetch(`${url}/api/sessions/e1/export`);
    assert.match(exp.headers.get('content-disposition') ?? '', /e1\.mar"/);
    const file = Buffer.from(await exp.arrayBuffer());
    const proof = await (await fetch(`${url}/api/sessions/e1/proof`)).json() as { head: { hash: string; depth: number }; messages: number };
    assert.equal(proof.messages, 4); assert.equal(proof.head.depth, 1);
    const verify = async (body: Buffer | string, q = '') => (await (await fetch(`${url}/api/verify${q}`, { method: 'POST', headers: H, body: new Uint8Array(Buffer.from(body)) })).json()) as { ok: boolean; error?: string; messages?: number; head?: string };

    const green = await verify(file);
    assert.equal(green.ok, true); assert.equal(green.messages, 4); assert.equal(green.head, proof.head.hash);
    assert.equal((await verify(file, `?head=${proof.head.hash}`)).ok, true);
    // cohérent en interne mais pas la tête attendue : refusé et dit pourquoi
    const wrongHead = await verify(file, `?head=${'0'.repeat(64)}`);
    assert.equal(wrongHead.ok, false); assert.match(wrongHead.error ?? '', /réécrit/);

    // 1 octet d'un message modifié => rouge
    const text = file.toString('utf8');
    assert.ok(text.includes('Mon code est 4242'));
    assert.equal((await verify(text.replace('Mon code est 4242', 'Mon code est 4243'))).ok, false);
    // 1 caractère d'un hash de checkpoint modifié => rouge
    const doc = JSON.parse(text);
    const first = Object.keys(doc.state.checkpoints)[0];
    const flipped = JSON.stringify(doc).split(first).join(first.slice(0, -1) + (first.endsWith('0') ? '1' : '0'));
    assert.equal((await verify(flipped)).ok, false);
    // tête annoncée modifiée => rouge
    doc.head.depth = 7;
    assert.equal((await verify(JSON.stringify(doc))).ok, false);
    // pas un .mar
    assert.equal((await verify('{"a":1}')).ok, false);
    assert.equal((await verify('pas du json')).ok, false);
    assert.equal((await fetch(`${url}/api/verify`, { method: 'POST', body: 'x' })).status, 403); // sans en-tête
  } finally { app.close(); fo.server.close(); removeTree(dir); }
});

test('app : curseur de fenêtre (validation, avertissement, transmission) et RAG branché', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-app-'));
  const fo = fakeOllama(); const ollama = await listen(fo.server);
  const { ExampleKeywordRag } = await import('../plugins/example-rag.js');
  const app = await createApp({ dataDir: dir, ollamaUrl: ollama, windowSize: 4000, maxModelBytes: 1 << 20, rag: new ExampleKeywordRag() });
  const url = await listen(app);
  try {
    const st = await (await fetch(`${url}/api/status`)).json() as { windowSize: number; rag: boolean };
    assert.equal(st.windowSize, 4000); assert.equal(st.rag, true);
    assert.equal((await fetch(`${url}/api/window-check?size=50`)).status, 400);
    const chk = await (await fetch(`${url}/api/window-check?size=100000000`)).json().catch(() => null);
    assert.equal(chk.error !== undefined, true); // au-delà du maximum
    const ok = await (await fetch(`${url}/api/window-check?size=4000`)).json() as { windowSize: number; warnings: string[] };
    assert.equal(ok.windowSize, 4000);

    assert.equal((await post(`${url}/api/chat`, { session: 'w1', model: 'fake', message: 'x', windowSize: 3 })).status, 400);
    await post(`${url}/api/chat`, { session: 'w1', model: 'fake', message: 'Mon code de coffre est 4242' });
    await post(`${url}/api/chat`, { session: 'w1', model: 'fake', message: 'cuisine' });
    await post(`${url}/api/chat`, { session: 'w1', model: 'fake', message: 'pâtes' });
    // Deux échanges de remplissage : le passage sort de la fenêtre récente (6 derniers messages), sinon le modèle le reçoit
    // déjà et le RAG ne compte plus comme apport. L'assertion ci-dessous reste la même.
    await post(`${url}/api/chat`, { session: 'w1', model: 'fake', message: 'fond 1' });
    await post(`${url}/api/chat`, { session: 'w1', model: 'fake', message: 'fond 2' });
    const t = await (await post(`${url}/api/chat`, { session: 'w1', model: 'fake', message: 'rappelle mon code de coffre', windowSize: 8000 })).json() as { windowSize: number; rag?: { verified: number; rejected: unknown[] }; warnings: string[] };
    assert.equal(t.windowSize, 8000);
    assert.ok((t.rag?.verified ?? 0) >= 1); assert.equal(t.rag?.rejected.length, 0);
    const sent = fo.seen.chat[fo.seen.chat.length - 1];
    assert.ok(sent.some((m) => m.content === 'Mon code de coffre est 4242'));
  } finally { app.close(); fo.server.close(); removeTree(dir); }
});

test('app : Mémoire — export .mar (une session, puis tout), import sur une autre machine, altération refusée, fusion sans doublon', async () => {
  const dirA = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-app-')); const dirB = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-app-'));
  const fo = fakeOllama(); const ollama = await listen(fo.server);
  const A = await boot(dirA, ollama); const B = await boot(dirB, ollama);
  try {
    for (const s of ['s1', 's2', 's3']) for (let i = 0; i < 3; i++) await post(`${A.url}/api/chat`, { session: s, model: 'fake', message: `${s} message ${i}` });
    const scan = await (await fetch(`${A.url}/api/memory/scan?all=1`)).json() as { sessions: number; messages: number; media: number };
    assert.deepEqual([scan.sessions, scan.messages, scan.media], [3, 18, 0]);
    const one = await fetch(`${A.url}/api/memory/export?session=s1`);
    assert.match(one.headers.get('content-disposition')!, /filename="assistant-\d{4}-\d{2}-\d{2}\.mar"/);
    const all = Buffer.from(await (await fetch(`${A.url}/api/memory/export?all=1`)).arrayBuffer());
    assert.equal(all.subarray(0, 2).toString(), 'PK');
    assert.equal((await fetch(`${A.url}/api/memory/export?session=nope`)).status, 404);
    const verify = async (b: Buffer) => (await (await fetch(`${A.url}/api/verify`, { method: 'POST', headers: H, body: new Uint8Array(b) })).json()) as { ok: boolean; messages?: number };
    assert.deepEqual(await verify(all).then((v) => [v.ok, v.messages]), [true, 18]);
    const bad = Buffer.from(all); bad[bad.length >> 1] ^= 1;
    assert.equal((await verify(bad)).ok, false);

    const imp = (b: Buffer, q = '') => fetch(`${B.url}/api/memory/import${q}`, { method: 'POST', headers: H, body: new Uint8Array(b) });
    assert.equal((await imp(bad)).status, 422);
    assert.equal((await fetch(`${B.url}/api/memory/import`, { method: 'POST', body: new Uint8Array(all) })).status, 403); // en-tête requis
    const ok = await (await imp(all)).json() as { imported: number; messagesAdded: number };
    assert.deepEqual([ok.imported, ok.messagesAdded], [3, 18]);
    const list = await (await fetch(`${B.url}/api/sessions`)).json() as { sessions: { id: string }[] };
    assert.deepEqual(list.sessions.map((s) => s.id).sort(), ['s1', 's2', 's3']);
    const h = await (await fetch(`${B.url}/api/sessions/s2`)).json() as { verified: boolean; messages: unknown[] };
    assert.equal(h.verified, true); assert.equal(h.messages.length, 6);
    const again = await (await imp(all)).json() as { imported: number; messagesAdded: number };
    assert.deepEqual([again.imported, again.messagesAdded], [0, 0]);
    // la mémoire importée survit au redémarrage de l'app B
    B.app.close();
    const B2 = await boot(dirB, ollama);
    assert.equal(((await (await fetch(`${B2.url}/api/sessions`)).json()) as { sessions: unknown[] }).sessions.length, 3);
    B2.app.close();
  } finally { A.app.close(); B.app.close(); fo.server.close(); removeTree(dirA); removeTree(dirB); }
});

test('app : onglet Proxy — démarrer, utiliser avec un client OpenAI, partager la mémoire avec l\'app, arrêter', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-app-'));
  const seen: unknown[] = [];
  const upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = []; req.on('data', (c) => chunks.push(c));
    req.on('end', () => { seen.push(JSON.parse(Buffer.concat(chunks).toString())); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'via proxy' }, finish_reason: 'stop' }] })); });
  });
  const up = await listen(upstream);
  const app = await createApp({ dataDir: dir, ollamaUrl: up.replace(/\/$/, ''), windowSize: 4000, maxModelBytes: 1 << 20, proxyPort: 0 });
  const url = await listen(app);
  try {
    const st = await (await fetch(`${url}/api/proxy`)).json() as { active: boolean; upstream: string };
    assert.equal(st.active, false); assert.equal(st.upstream, `${up}/v1`);
    assert.equal((await fetch(`${url}/api/proxy/start`, { method: 'POST' })).status, 403); // en-tête requis
    const started = await (await fetch(`${url}/api/proxy/start`, { method: 'POST', headers: H })).json() as { active: boolean; url: string };
    assert.equal(started.active, true); assert.match(started.url, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    const r = await fetch(`${started.url}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'Bonjour proxy' }] }) });
    assert.equal(((await r.json()) as { choices: { message: { content: string } }[] }).choices[0].message.content, 'via proxy');
    await new Promise((r2) => setTimeout(r2, 50));
    const list = await (await fetch(`${url}/api/sessions`)).json() as { sessions: { id: string; title: string }[] };
    assert.deepEqual(list.sessions.map((s) => [s.id, s.title]), [['default', 'Bonjour proxy']]);
    assert.equal(((await (await fetch(`${url}/api/proxy`)).json()) as { active: boolean }).active, true);
    await fetch(`${url}/api/proxy/stop`, { method: 'POST', headers: H });
    assert.equal(((await (await fetch(`${url}/api/proxy`)).json()) as { active: boolean }).active, false);
    await assert.rejects(() => fetch(`${started.url}/models`));
  } finally { app.close(); upstream.close(); removeTree(dir); }
});

test('app : nouvelle session en minuscules seulement ; une session existante reste utilisable', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-app-'));
  const fo = fakeOllama(); const ollama = await listen(fo.server);
  const { app, url } = await boot(dir, ollama);
  try {
    const refus = await post(`${url}/api/chat`, { session: 'Alice', model: 'fake', message: 'bonjour' });
    assert.equal(refus.status, 400);
    assert.match((await refus.json() as { error: string }).error, /minuscules/);
    assert.equal((await post(`${url}/api/chat`, { session: 'alice', model: 'fake', message: 'bonjour' })).status, 200);
    assert.equal((await post(`${url}/api/chat`, { session: 'alice', model: 'fake', message: 'encore' })).status, 200);
  } finally { app.close(); fo.server.close(); removeTree(dir); }
});

test('app : page sans script inline, script servi depuis self, CSP sans unsafe-inline en script', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-app-'));
  const fo = fakeOllama(); const ollama = await listen(fo.server);
  const { app, url } = await boot(dir, ollama);
  try {
    const page = await fetch(`${url}/`);
    const csp = page.headers.get('content-security-policy') ?? '';
    assert.equal(/script-src ([^;]*)/.exec(csp)?.[1], "'self'");
    const html = await page.text();
    assert.equal(html.includes('<script>'), false, 'aucun script inline');
    assert.match(html, /<script src="\/app\.js"><\/script>/);
    assert.equal(/\son[a-z]+\s*=/.test(html), false, 'aucun gestionnaire on… inline');
    const js = await fetch(`${url}/app.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type') ?? '', /^text\/javascript/);
    assert.equal(await js.text(), (await fs.readFile(new URL('../app/public/app.js', import.meta.url))).toString('utf8'));
  } finally { app.close(); fo.server.close(); removeTree(dir); }
});

test('app : audit zippé dans l\'ordre de tri, même si le système renvoie un autre ordre', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-app-'));
  const audit = path.join(dir, 'exports', 'memoire.audit');
  await fs.mkdir(path.join(audit, 'm'), { recursive: true });
  for (const f of ['z.json', 'a.json', 'm/b.json']) await fs.writeFile(path.join(audit, f), JSON.stringify({ f }));
  const fo = fakeOllama(); const ollama = await listen(fo.server);
  // Sous Windows, readdir ne trie pas : on force l'ordre inverse, pour prouver que le serveur trie lui-même.
  const realReaddir = realFs.readdirSync;
  realFs.readdirSync = ((...args: unknown[]) => (realReaddir as (...a: unknown[]) => unknown[])(...args).reverse()) as typeof realFs.readdirSync;
  syncBuiltinESMExports();
  try {
    const { app, url } = await boot(dir, ollama);
    try {
      const res = await fetch(`${url}/api/memory/audit.zip`);
      assert.equal(res.status, 200);
      const zip = Buffer.from(await res.arrayBuffer());
      const at = ['a.json', 'm/b.json', 'z.json'].map((n) => zip.indexOf(`memoire.audit/${n}`));
      assert.ok(at.every((p) => p >= 0), 'entrées présentes');
      assert.deepEqual(at, [...at].sort((x, y) => x - y), 'en-têtes locaux dans l\'ordre trié');
    } finally { app.close(); }
  } finally {
    realFs.readdirSync = realReaddir; syncBuiltinESMExports();
    fo.server.close(); removeTree(dir);
  }
});

test('app Glass Box : journal des tours, audit généré et revérifié, falsification du journal détectée, mode auto', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-app-gb-'));
  const fo = fakeOllama(); const ollama = await listen(fo.server);
  let { app, url } = await boot(dir, ollama);
  try {
    await post(`${url}/api/chat`, { session: 'g1', model: 'fake', message: 'Mon code est 4242' });
    const t2 = await (await post(`${url}/api/chat`, { session: 'g1', model: 'fake', message: 'Quel est mon code ?' })).json() as { windowSize: number };
    assert.equal(t2.windowSize, 4000);
    // 1. la liste des tours : entrée réellement envoyée, sortie, checkpoint, modèle
    const r = await (await fetch(`${url}/api/memory/turns?session=g1`)).json() as { ok: boolean; turns: { seq: number; model: string; sent: { role: string; content: string }[]; answer: string; checkpoint: string; windowSize: number }[] };
    assert.equal(r.ok, true); assert.equal(r.turns.length, 2);
    assert.equal(r.turns[1].model, 'fake'); assert.match(r.turns[1].checkpoint, /^[0-9a-f]{64}$/);
    assert.ok(r.turns[1].sent.some((m) => m.content === 'Mon code est 4242'), "l'entrée du 2e tour contient la mémoire relue");
    assert.equal(r.turns[1].sent.at(-1)!.content, 'Quel est mon code ?'); assert.equal(r.turns[1].answer, fo.seen.chat.length ? `reçu ${fo.seen.chat[1].length}` : '');
    assert.equal((await fetch(`${url}/api/memory/turns?session=../x`)).status, 400);
    // 2. l'audit : dossier généré, revérifié, téléchargeable
    const a = await (await post(`${url}/api/memory/audit`, {})).json() as { ok: boolean; turns: number; journaled: number; auditDir: string; files: string[] };
    assert.equal(a.ok, true); assert.equal(a.turns, 2); assert.equal(a.journaled, 2);
    assert.match(await fs.readFile(path.join(a.auditDir, 'index.md'), 'utf8'), /g1.*chaîne intacte/);
    assert.match(await fs.readFile(path.join(a.auditDir, 'session-g1.md'), 'utf8'), /Quel est mon code/);
    const zip = await fetch(`${url}/api/memory/audit.zip`); assert.equal(zip.status, 200); assert.equal(zip.headers.get('content-type'), 'application/zip');
    assert.equal((await zip.arrayBuffer()).byteLength > 200, true);
    // 3. le journal est conservé après redémarrage
    app.close(); ({ app, url } = await boot(dir, ollama));
    assert.equal(((await (await fetch(`${url}/api/memory/turns?session=g1`)).json()) as { turns: unknown[] }).turns.length, 2);
    // 4. falsification du journal : détectée à l'affichage et à la génération de l'audit
    const f = path.join(dir, 'turns', 'g1.jsonl'); const txt = await fs.readFile(f, 'utf8');
    await fs.writeFile(f, txt.replace('Mon code est 4242', 'Mon code est 0000'));
    const bad = await (await fetch(`${url}/api/memory/turns?session=g1`)).json() as { ok: boolean; error: string; turns: unknown[] };
    assert.equal(bad.ok, false); assert.equal(bad.turns.length, 0);
    const failed = await (await post(`${url}/api/memory/audit`, {})).json() as { ok: boolean; error?: string }; assert.equal(failed.ok, false, "l'audit signale la falsification");
    // 5. mode auto : propose la fenêtre ; un windowSize explicite l'emporte
    await fs.writeFile(f, txt);
    const auto = await (await post(`${url}/api/chat`, { session: 'g2', model: 'fake', message: 'Bonjour', auto: true })).json() as { windowSize: number };
    assert.equal(auto.windowSize, 2000);
    const both = await (await post(`${url}/api/chat`, { session: 'g2', model: 'fake', message: 'Bonjour encore', auto: true, windowSize: 8000 })).json() as { windowSize: number };
    assert.equal(both.windowSize, 8000);
  } finally { app.close(); fo.server.close(); removeTree(dir); }
});
