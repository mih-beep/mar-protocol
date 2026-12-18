// Test de fumée du serveur partagé : démarre le serveur compilé sur 127.0.0.1, vérifie la page d'accueil
// et le refus d'un hôte étranger (protection contre le DNS rebinding), puis s'arrête.
// Ne lance pas Electron : seul le serveur est testé ici. Le test tourne sous Node 22 comme sous Node 24.
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { startMarServer } from '../server-host.mjs';

function rawStatus(url, host) {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: u.hostname, port: u.port, path: '/', headers: { Host: host } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
}

async function run() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mar-smoke-'));
  let mar;
  try {
    mar = await startMarServer({ dataDir });

    const page = await fetch(`${mar.url}/`);
    if (page.status !== 200) throw new Error(`page d'accueil : statut ${page.status}`);
    if (!(page.headers.get('content-type') ?? '').includes('text/html')) throw new Error("page d'accueil : pas du HTML");
    const html = await page.text();
    if (!html.includes('<title>MAR</title>')) throw new Error('page d\'accueil sans le titre MAR');

    const foreign = await rawStatus(mar.url, 'evil.example');
    if (foreign !== 403) throw new Error(`hôte étranger non refusé (statut ${foreign})`);

    console.log(`smoke OK : serveur ${mar.url}, page d'accueil et refus d'hôte vérifiés`);
  } finally {
    if (mar) await mar.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

run().then(
  () => process.exit(0),
  (err) => {
    console.error(`smoke KO : ${err.message}`);
    process.exit(1);
  },
);
