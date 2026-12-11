import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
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
  const app = await createApp({ dataDir, ollamaUrl, budgetTokens: 2000, maxModelBytes: 1 << 20 });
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
  } finally { app.close(); fo.server.close(); await fs.rm(dir, { recursive: true }); }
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
  try { await assert.rejects(createApp({ dataDir: dir, ollamaUrl: ollama, budgetTokens: 2000, maxModelBytes: 1 << 20 })); }
  finally { fo.server.close(); await fs.rm(dir, { recursive: true }); }
});

test('app : un moteur en échec ne scelle rien', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-app-'));
  const { app, url } = await boot(dir, 'http://127.0.0.1:1'); // personne n'écoute
  try {
    const r = await post(`${url}/api/chat`, { session: 'a1', model: 'fake', message: 'bonjour' });
    assert.equal(r.status, 502);
    assert.deepEqual(((await (await fetch(`${url}/api/sessions`)).json()) as { sessions: unknown[] }).sessions, []);
  } finally { app.close(); await fs.rm(dir, { recursive: true }); }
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
  } finally { app.close(); await fs.rm(dir, { recursive: true }); }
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
  } finally { app.close(); fo.server.close(); await fs.rm(dir, { recursive: true }); }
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
  } finally { app.close(); fo.server.close(); await fs.rm(dir, { recursive: true }); }
});
