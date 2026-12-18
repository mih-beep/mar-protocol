// Démarre le serveur MAR (app/server.ts, compilé dans dist-server/) sur 127.0.0.1, sur un port libre, et renvoie son adresse.
// Module partagé par l'application Electron (main.cjs) et par le test de fumée (scripts/smoke.mjs) : le même code démarre dans les deux cas.
// Les variables d'environnement sont celles de `npm run app` (OLLAMA_URL, MAR_APP_DATA, MAR_WINDOW_SIZE, MAR_PROXY_PORT, ...).
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const compiled = (...parts) => pathToFileURL(path.join(HERE, 'dist-server', ...parts)).href;

/**
 * @param {{ dataDir: string, port?: number, env?: Record<string, string | undefined> }} opts
 * @returns {Promise<{ url: string, server: import('node:http').Server, close: () => Promise<void> }>}
 */
export async function startMarServer({ dataDir, port = 0, env = process.env }) {
  const { createApp } = await import(compiled('app', 'server.js'));
  const { assertWindowSize } = await import(compiled('src', 'index.js'));
  const server = await createApp({
    dataDir,
    ollamaUrl: env.OLLAMA_URL ?? 'http://localhost:11434',
    windowSize: assertWindowSize(Number(env.MAR_WINDOW_SIZE ?? 4000)),
    hmacKey: env.MAR_HMAC_KEY,
    maxModelBytes: Number(env.MAR_APP_MAX_MODEL_GB ?? 100) * 2 ** 30,
    proxyPort: Number(env.MAR_PROXY_PORT ?? 8080),
    proxyUpstream: env.MAR_PROXY_UPSTREAM,
    proxyApiKey: env.MAR_PROXY_UPSTREAM ? (env.MAR_UPSTREAM_API_KEY ?? env.OPENAI_API_KEY) : undefined,
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}`,
    server,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
