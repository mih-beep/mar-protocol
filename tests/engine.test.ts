import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { openAICompatible, createEngine } from '../examples/engines/engine.js';

/** Faux serveur compatible OpenAI (SSE), fragmenté pour tester le découpage de flux. */
function fakeServer(): Promise<{ url: string; seen: any[]; close: () => Promise<void> }> {
  const seen: any[] = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const sse = [
        'data: ' + JSON.stringify({ choices: [{ delta: { role: 'assistant' } }] }) + '\n\n',
        'data: ' + JSON.stringify({ choices: [{ delta: { content: 'Bon' } }] }) + '\n\n',
        'data: ' + JSON.stringify({ choices: [{ delta: { content: 'jour' } }] }) + '\n\n',
        'data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 42, completion_tokens: 2 } }) + '\n\n',
        'data: [DONE]\n\n'
      ].join('');
      const mid = Math.floor(sse.length / 2); // coupe au milieu d'une ligne
      res.write(sse.slice(0, mid));
      setTimeout(() => { res.write(sse.slice(mid)); res.end(); }, 10);
    });
  });
  return new Promise((resolve) =>
    srv.listen(0, '127.0.0.1', () =>
      resolve({ url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1`, seen, close: () => new Promise((r) => srv.close(() => r())) })
    )
  );
}

test('client compatible OpenAI : flux SSE, usage, TTFT, en-têtes', async () => {
  const s = await fakeServer();
  const e = openAICompatible('fake', s.url, 'm', 'secret');
  const r = await e.chat([{ role: 'user', content: 'salut' }], { maxTokens: 8 });
  assert.equal(r.text, 'Bonjour');
  assert.equal(r.promptTokens, 42);
  assert.equal(r.completionTokens, 2);
  assert.ok(r.ttftMs !== undefined && r.ttftMs <= r.totalMs);
  assert.equal(s.seen[0].url, '/v1/chat/completions');
  assert.equal(s.seen[0].auth, 'Bearer secret');
  assert.equal(s.seen[0].body.stream, true);
  assert.equal(s.seen[0].body.max_tokens, 8);
  await s.close();
});

test('moteur : erreur HTTP explicite, moteur inconnu, MAR_MODEL requis, mock hors ligne', async () => {
  const srv = http.createServer((_q, res) => { res.writeHead(500); res.end('boom'); });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1`;
  await assert.rejects(openAICompatible('x', url, 'm').chat([{ role: 'user', content: 'a' }]), /HTTP 500/);
  await new Promise<void>((r) => srv.close(() => r()));
  assert.throws(() => createEngine('inconnu'), /Moteur inconnu/);
  assert.throws(() => createEngine('vllm'), /MAR_MODEL/);
  assert.equal((await createEngine('mock').chat([{ role: 'user', content: 'x' }])).text.startsWith('[mock]'), true);
});
