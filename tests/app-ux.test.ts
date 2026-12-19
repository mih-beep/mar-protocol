import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApp } from '../app/server.js';
import { removeTree } from '../src/portable.js';
import { readSettings, parseSettingsPatch, defaultSettings, SettingsError } from '../app/settings.js';
import { ragOptions, resolveRag } from '../app/rag-catalog.js';
import { findJargon } from '../src/ux-vocabulary.js';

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

// --- F.0 / F.1 : réglages et moteur de recherche -------------------------------------------------------------------

async function boot(dir: string, extra: Partial<Parameters<typeof createApp>[0]> = {}) {
  const app = await createApp({ dataDir: dir, ollamaUrl: 'http://127.0.0.1:9', windowSize: 4000, maxModelBytes: 1 << 20, ...extra });
  const url = await listen(app);
  return { app, url, close: () => { app.closeAllConnections(); app.close(); } };
}
const put = (url: string, body: unknown) => fetch(`${url}/api/settings`, { method: 'PUT', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify(body) });
const get = async (url: string) => (await (await fetch(`${url}/api/settings`)).json()) as { mode: string; rag: string; engine: string; options: { id: string; available: boolean; engine?: string; expertNote?: string; help: string }[] };

test('défaut : mode débutant, moteur Classique ; la vue débutant ne montre aucun nom technique', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-ux-'));
  const { url, close } = await boot(dir);
  try {
    const s = await get(url);
    assert.equal(s.mode, 'debutant'); assert.equal(s.rag, 'classique'); assert.equal(s.engine, 'classique');
    assert.deepEqual(s.options.map((o) => o.id), ['classique', 'intelligent', 'jeu', 'personnalise']);
    assert.equal(s.options.find((o) => o.id === 'classique')!.available, true);
    assert.equal(s.options.find((o) => o.id === 'intelligent')!.available, false, 'Intelligent est annoncé, pas livré');
    for (const o of s.options) { assert.equal('engine' in o, false, 'pas de nom de moteur en débutant'); assert.equal('expertNote' in o, false); }
    const brut = await (await fetch(`${url}/api/settings`)).text();
    assert.deepEqual(findJargon(brut), [], 'aucun mot de la liste noire dans la réponse débutant');
    assert.equal(fsSync.existsSync(path.join(dir, 'rag', 'index.sqlite')), true, 'index Classique créé dans le dossier de données');
  } finally { close(); await removeTree(dir); }
});

test('expert : les noms techniques apparaissent ; le changement de mode persiste', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-ux-'));
  let b = await boot(dir);
  try {
    assert.equal((await put(b.url, { mode: 'expert' })).status, 200);
    const s = await get(b.url);
    assert.equal(s.mode, 'expert');
    assert.match(s.options.find((o) => o.id === 'classique')!.engine!, /MARLocalRag/, 'nom technique visible en expert');
  } finally { b.close(); }
  b = await boot(dir); // redémarrage : le réglage a été relu
  try { assert.equal((await get(b.url)).mode, 'expert', 'persisté dans settings.json'); }
  finally { b.close(); await removeTree(dir); }
});

test('moteur indisponible refusé avec un message clair ; réglage inconnu refusé ; rien n\'est changé', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-ux-'));
  const { url, close } = await boot(dir);
  try {
    const intel = await put(url, { rag: 'intelligent' });
    assert.equal(intel.status, 409);
    // Sémantique : le message dit quoi faire (activer le modèle local, ou configurer Ollama), il ne promet plus une sortie « bientôt ».
    assert.match((await intel.json() as { error: string }).error, /activez le modèle local/);
    const jeu = await put(url, { rag: 'jeu' });
    assert.equal(jeu.status, 409);
    assert.match((await jeu.json() as { error: string }).error, /Pour développeurs de jeux/);
    assert.equal((await put(url, { rag: 'inconnu' })).status, 400);
    assert.equal((await put(url, { rag: 'classique', hack: true })).status, 400);
    assert.equal((await get(url)).rag, 'classique', 'aucun changement appliqué');
    assert.equal(fsSync.existsSync(path.join(dir, 'settings.json')), false, 'aucun fichier de réglages écrit après un refus');
  } finally { close(); await removeTree(dir); }
});

test('réglages : fichier 0600, valeur invalide ramenée au défaut, fichier abîmé sans erreur', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-ux-'));
  const { url, close } = await boot(dir);
  try {
    assert.equal((await put(url, { mode: 'expert', rag: 'classique' })).status, 200);
    if (process.platform !== 'win32') assert.equal(fsSync.statSync(path.join(dir, 'settings.json')).mode & 0o777, 0o600);
  } finally { close(); }
  const defaults = defaultSettings(false);
  fsSync.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ mode: 'n\'importe', rag: 'classique' }));
  assert.deepEqual(await readSettings(path.join(dir, 'settings.json'), defaults), { mode: 'debutant', rag: 'classique' });
  fsSync.writeFileSync(path.join(dir, 'settings.json'), '{ abîmé');
  assert.deepEqual(await readSettings(path.join(dir, 'settings.json'), defaults), defaults);
  await removeTree(dir);
});

test('changer de moteur ne touche ni aux documents ni à la mémoire scellée', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-ux-'));
  const fo = http.createServer((req, res) => {
    const chunks: Buffer[] = []; req.on('data', (c) => chunks.push(c));
    req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ message: { role: 'assistant', content: 'ok' }, prompt_eval_count: 5, eval_count: 2 })); });
  });
  const ollama = await new Promise<string>((r) => fo.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(fo.address() as AddressInfo).port}`)));
  const b = await boot(dir, { ollamaUrl: ollama });
  try {
    await fetch(`${b.url}/api/chat`, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify({ session: 'a', model: 'm', message: 'bonjour' }) });
    const avant = await (await fetch(`${b.url}/api/memory/scan?all=1`)).json();
    assert.equal((await put(b.url, { rag: 'classique' })).status, 200);
    assert.deepEqual(await (await fetch(`${b.url}/api/memory/scan?all=1`)).json(), avant);
  } finally { b.close(); fo.close(); await removeTree(dir); }
});

test('moteur personnalisé : défaut quand un plugin est branché ; nom du plugin seulement en expert', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-ux-'));
  const { ExampleKeywordRag } = await import('../plugins/example-rag.js');
  const b = await boot(dir, { rag: new ExampleKeywordRag() });
  try {
    const s = await get(b.url);
    assert.equal(s.rag, 'personnalise'); assert.equal(s.engine, 'personnalise');
    assert.equal(findJargon(await (await fetch(`${b.url}/api/settings`)).text()).length, 0);
    assert.doesNotMatch(await (await fetch(`${b.url}/api/settings`)).text(), /ExampleKeywordRag/, 'pas de nom de plugin en débutant');
    assert.equal((await put(b.url, { mode: 'expert' })).status, 200);
    assert.match((await get(b.url)).options.find((o) => o.id === 'personnalise')!.engine!, /ExampleKeywordRag/);
    assert.equal((await put(b.url, { rag: 'classique' })).status, 200);
    assert.equal((await get(b.url)).engine, 'classique', 'le choix de la personne est appliqué');
  } finally { b.close(); await removeTree(dir); }
});

test('catalogue : repli sur un moteur disponible avec message ; aucun moteur => derniers échanges seulement', () => {
  assert.deepEqual(resolveRag('classique', { hasSqlite: true }), { engine: 'classique' });
  const repli = resolveRag('personnalise', { hasSqlite: true });
  assert.equal(repli.engine, 'classique');
  assert.match(repli.note!, /Personnalisé n'est pas disponible : Classique est utilisé/);
  assert.equal(resolveRag('classique', { hasSqlite: false, pluginName: 'P' }).engine, 'personnalise');
  const aucun = resolveRag('classique', { hasSqlite: false });
  assert.equal(aucun.engine, 'none');
  assert.match(aucun.note!, /seuls les derniers échanges/);
  assert.equal(ragOptions({ hasSqlite: true, gameAdapter: 'unity' }, 'debutant').find((o) => o.id === 'jeu')!.available, true);
});

test('validation des réglages : champs inconnus et valeurs hors liste refusés avec un message humain', () => {
  assert.deepEqual(parseSettingsPatch({ mode: 'expert' }), { mode: 'expert' });
  assert.throws(() => parseSettingsPatch({ mode: 'pro' }), (e: unknown) => e instanceof SettingsError && /Mode inconnu/.test((e as Error).message));
  assert.throws(() => parseSettingsPatch({ foo: 1 }), (e: unknown) => e instanceof SettingsError && /Réglage inconnu : foo/.test((e as Error).message));
});

// --- F.3 : statistiques « En chiffres » (routes) -------------------------------------------------------------------

function fakeEngine(withCounts: boolean) {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []; req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const msgs = (JSON.parse(Buffer.concat(chunks).toString() || '{}').messages ?? []) as unknown[];
      const counts = withCounts ? { prompt_eval_count: msgs.length * 50, eval_count: 7 } : {};
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: { role: 'assistant', content: 'réponse' }, ...counts }));
    });
  });
  return server;
}
const chat = (url: string, session: string, message: string) => fetch(`${url}/api/chat`, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify({ session, model: 'm', message }) });

test('stats : tour enregistré après un vrai échange, vue débutant sans jargon, retour 👍 compté, 0600', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-ux-'));
  const eng = fakeEngine(true); const ollama = await listen(eng);
  const b = await boot(dir, { ollamaUrl: ollama });
  try {
    await chat(b.url, 'st1', 'Bonjour, mon projet est une passerelle locale.');
    await chat(b.url, 'st1', 'Et la suite de notre discussion ?');
    const st = await (await fetch(`${b.url}/api/stats?range=all`)).text();
    const v = JSON.parse(st) as { turns: number; savedWords: number; approximate: boolean; incomplete: number; comparison: { withoutMemoryWords: number } };
    assert.equal(v.turns, 2); assert.equal(v.approximate, true); assert.equal(v.incomplete, 0);
    assert.equal(typeof v.savedWords, 'number');
    assert.deepEqual(findJargon(st), [], `réponse débutant : ${st}`);
    const tours = await (await fetch(`${b.url}/api/stats/tours?range=all`)).json() as { tours: { id: string; savedWords: number | null; complete: boolean }[] };
    assert.equal(tours.tours.length, 2);
    assert.deepEqual(findJargon(JSON.stringify(tours)), [], 'liste des tours sans jargon en débutant');
    const id = tours.tours[0].id;
    assert.equal((await fetch(`${b.url}/api/stats/tour/${id}`)).status, 200);
    assert.equal((await fetch(`${b.url}/api/stats/tour/${'0'.repeat(64)}`)).status, 404);

    assert.equal((await fetch(`${b.url}/api/stats/feedback`, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify({ tourId: id, vote: 'up' }) })).status, 200);
    assert.equal((await fetch(`${b.url}/api/stats/feedback`, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify({ tourId: id, vote: 'peut-être' }) })).status, 400);
    assert.equal((await fetch(`${b.url}/api/stats/feedback`, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify({ tourId: '0'.repeat(64), vote: 'up' }) })).status, 404);
    const after = await (await fetch(`${b.url}/api/stats?range=all`)).json() as { feedback: { up: number; positiveRatio: number } };
    assert.deepEqual([after.feedback.up, after.feedback.positiveRatio], [1, 1]);

    assert.equal((await fetch(`${b.url}/api/stats?range=jamais`)).status, 400);
    if (process.platform !== 'win32') {
      const f = fsSync.readdirSync(path.join(dir, 'stats')).find((n) => n.endsWith('.jsonl'))!;
      assert.equal(fsSync.statSync(path.join(dir, 'stats', f)).mode & 0o777, 0o600);
    }
    const expert = await (await put(b.url, { mode: 'expert' })).json() as { mode: string };
    assert.equal(expert.mode, 'expert');
    const vExpert = await (await fetch(`${b.url}/api/stats?range=all`)).json() as { raw?: { baselineMethod: string } };
    assert.equal(vExpert.raw?.baselineMethod, 'chars4', 'la méthode d\'estimation est visible en expert');
  } finally { b.close(); eng.close(); await removeTree(dir); }
});

test('stats : moteur sans compteurs => tour incomplet, économie non mesurée, jamais inventée', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-ux-'));
  const eng = fakeEngine(false); const ollama = await listen(eng);
  const b = await boot(dir, { ollamaUrl: ollama });
  try {
    await chat(b.url, 'st2', 'une question sans compteurs');
    const tours = await (await fetch(`${b.url}/api/stats/tours?range=all`)).json() as { tours: { complete: boolean; savedWords: number | null }[] };
    assert.equal(tours.tours[0].complete, false);
    assert.equal(tours.tours[0].savedWords, null);
    const v = await (await fetch(`${b.url}/api/stats?range=all`)).json() as { incomplete: number; savedWords: number };
    assert.deepEqual([v.incomplete, v.savedWords], [1, 0]);
  } finally { b.close(); eng.close(); await removeTree(dir); }
});

// --- Arrêt : Windows refuse de supprimer un fichier encore ouvert ------------------------------------------------

test('arrêt : l’index Classique est fermé dès close(), sans attendre la fin des connexions', { skip: !fsSync.existsSync('/proc/self/fd') }, async () => {
  const dir = fsSync.realpathSync(await fs.mkdtemp(path.join(os.tmpdir(), 'mar-close-')));
  const index = path.join(dir, 'rag', 'index.sqlite');
  // Fichiers ouverts par ce processus (Linux seulement) : l'index doit l'être pendant la vie du serveur.
  const ouverts = (): string[] => fsSync.readdirSync('/proc/self/fd').flatMap((fd) => {
    try { return [fsSync.readlinkSync(`/proc/self/fd/${fd}`)]; } catch { return []; }
  });
  const b = await boot(dir);
  try {
    assert.ok(ouverts().includes(index), 'précondition : l’index est ouvert pendant la vie du serveur');
    b.app.close(); // sans attendre : la suppression du dossier juste après doit réussir sous Windows
    assert.ok(!ouverts().includes(index), 'close() : l’index est fermé tout de suite, pas à la fin des connexions');
  } finally {
    b.app.closeAllConnections();
    await removeTree(dir);
  }
});
