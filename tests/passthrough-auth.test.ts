import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { MARContentStore, MAROpenAIProxy, marCli } from '../src/index.js';

// Mode « clé du client » (--passthrough-auth) : le proxy ne détient aucune clé fournisseur.
// Tests sur de vrais serveurs HTTP locaux : on vérifie les octets envoyés à l'amont, pas une intention.

interface Seen { headers: http.IncomingHttpHeaders; raw: string }

/** Faux amont : répond à la route OpenAI et à la route Anthropic native, et garde ce qu'il a reçu. */
async function upstream() {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({ headers: req.headers, raw: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url?.startsWith('/v1/messages')) {
        return void res.end(JSON.stringify({ id: 'msg', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
      }
      res.end(JSON.stringify({ id: 'c', object: 'chat.completion', model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  return {
    seen, base: `http://127.0.0.1:${port}`, url: `http://127.0.0.1:${port}/v1`,
    close: () => { server.closeAllConnections(); return new Promise<void>((r) => server.close(() => r())); }
  };
}

const TOKEN = 'jeton-local-0123456789';
const CLIENT_KEY = 'sk-cle-du-client-0123456789';
async function post(url: string, headers: Record<string, string>, body: unknown = { model: 'm', messages: [{ role: 'user', content: 'bonjour' }] }) {
  return fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
}

test('passthrough sans apiKey : la clé du client atteint l\'amont telle quelle, le proxy n\'en garde aucune', async () => {
  const up = await upstream();
  const proxy = new MAROpenAIProxy({ store: new MARContentStore(), upstreamUrl: up.url, passthroughAuth: true, onWarning: () => {} });
  const { url } = await proxy.listen(0);
  try {
    const r = await post(url + '/chat/completions', { authorization: `Bearer ${CLIENT_KEY}` });
    assert.equal(r.status, 200);
    assert.equal(up.seen[0].headers.authorization, `Bearer ${CLIENT_KEY}`);
  } finally { await proxy.close(); await up.close(); }
});

test('passthrough + accessToken : le jeton arrive dans x-mar-access-token, il n\'est jamais relayé à l\'amont', async () => {
  const up = await upstream();
  const proxy = new MAROpenAIProxy({ store: new MARContentStore(), upstreamUrl: up.url, passthroughAuth: true, accessToken: TOKEN, onWarning: () => {} });
  const { url } = await proxy.listen(0);
  try {
    const sans = await post(url + '/chat/completions', { authorization: `Bearer ${CLIENT_KEY}` });
    assert.equal(sans.status, 401, 'sans jeton : refusé');
    const avec = await post(url + '/chat/completions', { authorization: `Bearer ${CLIENT_KEY}`, 'x-mar-access-token': TOKEN });
    assert.equal(avec.status, 200);
    assert.equal(up.seen.length, 1, 'une seule requête atteint l\'amont');
    assert.equal(up.seen[0].headers['x-mar-access-token'], undefined);
    assert.equal(up.seen[0].headers.authorization, `Bearer ${CLIENT_KEY}`);
    assert.equal(up.seen.some((s) => s.raw.includes(TOKEN) || JSON.stringify(s.headers).includes(TOKEN)), false, 'le jeton du proxy ne doit pas partir vers le fournisseur');
  } finally { await proxy.close(); await up.close(); }
});

test('passthrough + accessToken : le jeton n\'est pas accepté via Authorization, x-api-key ni ?key= (ces en-têtes portent la clé du client)', async () => {
  const up = await upstream();
  const proxy = new MAROpenAIProxy({ store: new MARContentStore(), upstreamUrl: up.url, passthroughAuth: true, accessToken: TOKEN, onWarning: () => {} });
  const { url } = await proxy.listen(0);
  try {
    assert.equal((await post(url + '/chat/completions', { authorization: `Bearer ${TOKEN}` })).status, 401);
    assert.equal((await post(url + '/chat/completions', { 'x-api-key': TOKEN })).status, 401);
    assert.equal((await post(url + '/chat/completions?key=' + TOKEN, {})).status, 401);
    assert.equal(up.seen.length, 0);
  } finally { await proxy.close(); await up.close(); }
});

test('passthrough anthropic natif : la x-api-key du client est transmise, aucune clé du proxy n\'est ajoutée', async () => {
  const up = await upstream();
  const proxy = new MAROpenAIProxy({ store: new MARContentStore(), upstreams: { anthropic: { url: up.base } }, passthroughAuth: true, accessToken: TOKEN, onWarning: () => {} });
  const { url } = await proxy.listen(0);
  const root = url.replace(/\/v1$/, '');
  try {
    const body = { model: 'm', max_tokens: 16, messages: [{ role: 'user', content: 'bonjour' }] };
    const r = await post(root + '/v1/messages', { 'x-api-key': CLIENT_KEY, 'x-mar-access-token': TOKEN, 'anthropic-version': '2023-06-01' }, body);
    assert.equal(r.status, 200);
    assert.equal(up.seen[0].headers['x-api-key'], CLIENT_KEY);
    assert.equal(up.seen[0].headers['x-mar-access-token'], undefined);
  } finally { await proxy.close(); await up.close(); }
});

test('passthrough exclut toute clé du proxy : apiKey et upstreams.*.apiKey sont refusés à la construction', () => {
  assert.throws(() => new MAROpenAIProxy({ store: new MARContentStore(), upstreamUrl: 'http://x/v1', passthroughAuth: true, apiKey: 'sk-x' }), /passthroughAuth exclut apiKey/);
  assert.throws(() => new MAROpenAIProxy({ store: new MARContentStore(), upstreams: { anthropic: { url: 'http://x', apiKey: 'sk-ant' } }, passthroughAuth: true }), /passthroughAuth exclut apiKey/);
  assert.throws(() => new MAROpenAIProxy({ store: new MARContentStore(), upstreams: { gemini: { apiKey: 'g' } }, passthroughAuth: true }), /passthroughAuth exclut apiKey/);
});

test('sans passthroughAuth : accessToken sans apiKey reste refusé (la règle de v4 ne change pas)', () => {
  assert.throws(() => new MAROpenAIProxy({ store: new MARContentStore(), upstreamUrl: 'http://x/v1', accessToken: TOKEN }), /accessToken exige une clé.*passthroughAuth/);
});

test('passthrough sans jeton : l\'écoute distante reste refusée', async () => {
  const proxy = new MAROpenAIProxy({ store: new MARContentStore(), upstreamUrl: 'http://x/v1', passthroughAuth: true, onWarning: () => {} });
  try {
    await assert.rejects(() => proxy.listen(0, '0.0.0.0'), /écoute distante refusée sans accessToken/);
  } finally { await proxy.close().catch(() => {}); }
});

test('cli --passthrough-auth : incompatible avec --ollama ; les clés de l\'environnement sont ignorées et signalées', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'mar-pt-'));
  let err = '';
  const bad = await marCli(['proxy', '--passthrough-auth', '--ollama', '--no-rag'], { out: () => {}, err: (t) => { err += t; }, env: {}, cwd });
  assert.equal(bad, 2);
  assert.match(err, /--passthrough-auth ne se combine pas avec --ollama/);

  let out = ''; err = '';
  const ac = new AbortController();
  const done = marCli(['proxy', '--passthrough-auth', '--port', '0', '--upstream', 'http://127.0.0.1:9/v1', '--no-rag', '--no-audit-log'], {
    out: (t) => { out += t; }, err: (t) => { err += t; }, cwd, signal: ac.signal,
    env: { OPENAI_API_KEY: 'sk-env-ne-doit-pas-servir', MAR_ACCESS_TOKEN: TOKEN }
  });
  await new Promise((r) => setTimeout(r, 300));
  ac.abort();
  assert.equal(await done, 0);
  assert.match(err, /clés de l'environnement sont ignorées/);
  assert.match(out, /celle du client, transmise telle quelle/);
  assert.match(out, /x-mar-access-token/);
  assert.doesNotMatch(out + err, /sk-env-ne-doit-pas-servir/);
});
