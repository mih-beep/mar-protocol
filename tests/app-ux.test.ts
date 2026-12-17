import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApp } from '../app/server.js';
import { removeTree } from '../src/portable.js';

const H = { 'x-mar-app': '1' };
const listen = (s: http.Server) => new Promise<string>((r) => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));

test('port du proxy occupé (vrai socket bloqué) : message humain exigé, aucune erreur système affichée', async () => {
  const bloqueur = http.createServer();
  await new Promise<void>((r) => bloqueur.listen(0, '127.0.0.1', () => r()));
  const port = (bloqueur.address() as AddressInfo).port;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-ux-'));
  const app = await createApp({ dataDir: dir, ollamaUrl: 'http://127.0.0.1:9', windowSize: 4000, maxModelBytes: 1 << 20, proxyPort: port });
  const url = await listen(app);
  try {
    const r = await fetch(`${url}/api/proxy/start`, { method: 'POST', headers: H });
    const body = await r.json() as { error: string; kind: string };
    assert.equal(r.status, 409);
    assert.equal(body.kind, 'port-busy');
    assert.equal(body.error, `Le port ${port} est déjà utilisé. Voulez-vous que MAR en choisisse un autre ?`);
    assert.doesNotMatch(body.error, /EADDRINUSE|address already in use/);
  } finally {
    app.closeAllConnections();
    app.close();
    bloqueur.close();
    await removeTree(dir);
  }
});
