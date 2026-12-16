import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { MARContentStore, MAROpenAIProxy } from '../src/index.js';
import { marWriteFile } from '../src/mar-file.js';

test("proxy : le paramètre ?key= (jeton d'accès du proxy) ne part jamais vers l'amont", async () => {
  const seen: { url: string; headers: http.IncomingHttpHeaders }[] = [];
  const up = http.createServer((req, res) => {
    seen.push({ url: req.url!, headers: req.headers });
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'x', object: 'chat.completion', model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    });
  });
  await new Promise<void>((resolve) => up.listen(0, '127.0.0.1', () => resolve()));
  const token = 'T'.repeat(24);
  const proxy = new MAROpenAIProxy({
    store: new MARContentStore(),
    upstreamUrl: `http://127.0.0.1:${(up.address() as { port: number }).port}`,
    apiKey: 'sk-vraie-cle-123456',
    accessToken: token,
    onWarning: () => {}
  });
  const { url } = await proxy.listen(0);
  try {
    const body = JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'bonjour' }] });
    const r = await fetch(`${url}/chat/completions?key=${token}&autre=1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body
    });
    assert.equal(r.status, 200);
    assert.equal(seen.length, 1);
    assert.ok(!seen[0].url.includes(token), "le jeton ne doit pas apparaître dans l'URL envoyée à l'amont");
    assert.ok(seen[0].url.includes('autre=1'), 'les autres paramètres de requête sont conservés');
    assert.ok(!Object.values(seen[0].headers).some((v) => String(v).includes(token)), "le jeton ne doit pas partir dans un en-tête amont");
  } finally {
    await proxy.close();
    up.close();
  }
});

test('.mar : fichier écrit en 0600 (lisible par le seul propriétaire), quel que soit le umask', { skip: process.platform === 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mar-mode-'));
  const file = path.join(dir, 'm.mar');
  marWriteFile(file, Buffer.from('contenu'));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});
