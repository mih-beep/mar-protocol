import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import { marWriteAudit, type MARAuditResult } from '../src/index.js';
import { createApp } from '../app/server.js';

// Un .mar et son audit contiennent toute la mémoire : ils ne doivent être lisibles que par le propriétaire.
const POSIX = process.platform !== 'win32';
const mode = (p: string): number => fs.statSync(p).mode & 0o777;
const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'mar-perm-'));
const listen = (s: http.Server) => new Promise<string>((r) => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));

test('audit : fichiers en 0600 et dossier turns en 0700, y compris par-dessus un fichier 0644 déjà présent', { skip: !POSIX }, () => {
  const root = path.join(tmp(), 'audit');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'index.md'), 'ancien contenu');
  fs.chmodSync(path.join(root, 'index.md'), 0o644);
  const result = {
    files: new Map([['index.md', '# index'], ['session-g1.md', 'contenu']]),
    manifest: {}, manifestText: '{}', summary: { sessions: 1, turns: 0, journaled: 0, rejected: 0 }
  } as unknown as MARAuditResult;
  marWriteAudit(root, result);
  for (const f of ['index.md', 'session-g1.md', 'audit.manifest.json']) assert.equal(mode(path.join(root, f)), 0o600, f);
  assert.equal(mode(path.join(root, 'turns')), 0o700);
  assert.equal(fs.readFileSync(path.join(root, 'index.md'), 'utf8'), '# index');
});

test('application : memoire.mar en 0600 et dossier exports en 0700 après un export', { skip: !POSIX }, async () => {
  const dataDir = tmp();
  // Faux Ollama minimal : une réponse de chat suffit à sceller une session.
  const ollama = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(req.url === '/api/chat'
        ? JSON.stringify({ message: { role: 'assistant', content: 'ok' }, prompt_eval_count: 3, eval_count: 1 })
        : JSON.stringify({ models: [{ name: 'fake:latest', size: 1 }] }));
    });
  });
  const ollamaUrl = await listen(ollama);
  const app = await createApp({ dataDir, ollamaUrl, windowSize: 4000, maxModelBytes: 1 << 20 });
  const url = await listen(app);
  const H = { 'content-type': 'application/json', 'x-mar-app': '1' };
  try {
    const chat = await fetch(`${url}/api/chat`, { method: 'POST', headers: H, body: JSON.stringify({ session: 'p1', model: 'fake', message: 'bonjour' }) });
    assert.equal(chat.status, 200);
    const r = await fetch(`${url}/api/memory/audit`, { method: 'POST', headers: H, body: '{}' });
    const j = await r.json() as { ok: boolean; file: string };
    assert.equal(j.ok, true);
    assert.equal(mode(j.file), 0o600);
    assert.equal(mode(path.dirname(j.file)), 0o700);
  } finally {
    app.close();
    ollama.close();
  }
});
