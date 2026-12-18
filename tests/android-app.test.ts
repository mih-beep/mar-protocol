// Tests de la logique de l'app Android (réglages, curseur, RAG, badge, valise, contrôleur) et du moteur embarqué, SANS appareil :
// le gestionnaire Node est exécuté avec le vrai SDK, relié à NodeMobileBackend par un canal en mémoire.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import * as sdk from '../src/index.js';
import { removeTree } from '../src/portable.js';
import { createHandler } from '../app-android/nodejs-project/handler.mjs';
import { DEFAULT_SETTINGS, WINDOW_PRESETS, loadSettings, normalizeSettings, proxyUrl, saveSettings, setWindowIndex, startProblem, toProxyConfig, windowTokens } from '../app-android/src/logic/settings.js';
import { SEMANTIC_INFO, effectiveRag, indexSummary, progressLabel, ragOptions } from '../app-android/src/logic/rag.js';
import { memoryBadge } from '../app-android/src/logic/badge.js';
import { exportValise, importValise } from '../app-android/src/logic/valise.js';
import { Controller } from '../app-android/src/logic/controller.js';
import { MockBackend } from '../app-android/src/backend/mock.js';
import { NodeMobileBackend, BackendError, fromBase64, toBase64, type NodeChannel } from '../app-android/src/backend/nodemobile.js';

const mem = () => { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) }; };

test('curseur : 4 crans (2k/4k/16k/32k) ; le toucher coupe le mode auto', () => {
  assert.deepEqual(WINDOW_PRESETS.map((p) => p.tokens), [2000, 4000, 16000, 32000]);
  assert.deepEqual(WINDOW_PRESETS.map((p) => p.label), ['Éco 2k', 'Équilibré 4k', 'Profond 16k', 'Max 32k']);
  const auto = { ...DEFAULT_SETTINGS, autoWindow: true };
  const moved = setWindowIndex(auto, 3);
  assert.equal(moved.autoWindow, false); assert.equal(windowTokens(moved), 32000);
  assert.equal(setWindowIndex(DEFAULT_SETTINGS, 99).windowIndex, DEFAULT_SETTINGS.windowIndex, 'cran invalide ignoré');
});

test('réglages : valeurs invalides → défauts, aller-retour du stockage, aucune levée', () => {
  const n = normalizeSettings({ port: 80, windowIndex: -1, rag: 'x', upstreamUrl: 'javascript:alert(1)', npcEntityId: '../etc', model: 'x'.repeat(500), proxyOn: 'oui' });
  assert.deepEqual(n, { ...DEFAULT_SETTINGS });
  const st = mem(); saveSettings(st, { ...DEFAULT_SETTINGS, port: 9090, windowIndex: 2, rag: 'npc', npcEntityId: 'pnj_1' });
  assert.equal(loadSettings(st).port, 9090); assert.equal(loadSettings(st).rag, 'npc');
  st.setItem('mar.settings', '{pas du json'); assert.deepEqual(loadSettings(st), DEFAULT_SETTINGS);
  assert.equal(proxyUrl(8080), 'http://127.0.0.1:8080/v1');
});

test('démarrage : refus clair (PNJ sans entité, API distante en http ou sans clé), config du proxy', () => {
  assert.equal(startProblem(DEFAULT_SETTINGS), null);
  assert.match(startProblem({ ...DEFAULT_SETTINGS, rag: 'npc' })!, /entité/);
  assert.match(startProblem({ ...DEFAULT_SETTINGS, upstreamUrl: 'http://api.exemple.com/v1' })!, /https/);
  assert.match(startProblem({ ...DEFAULT_SETTINGS, upstreamUrl: 'https://api.exemple.com/v1' })!, /clé/);
  assert.equal(startProblem({ ...DEFAULT_SETTINGS, upstreamUrl: 'https://api.exemple.com/v1', apiKey: 'k' }), null);
  const c = toProxyConfig({ ...DEFAULT_SETTINGS, windowIndex: 2, autoWindow: true, rag: 'npc', npcEntityId: 'pnj_1', apiKey: 'k' });
  assert.deepEqual(c, { port: 8080, upstreamUrl: 'http://127.0.0.1:8081/v1', apiKey: 'k', windowSize: 16000, autoWindow: true, rag: 'npc', npcEntityId: 'pnj_1', kvAccel: false });
});

test('RAG : un mode indisponible est grisé avec sa raison, jamais activé pour ne rien faire', () => {
  const old = { nodeVersion: '18.20.0', sqliteFts: false, embeddings: false };
  const o = ragOptions(old);
  assert.deepEqual(o.map((x) => x.enabled), [false, false, true]); assert.match(o[0].reason!, /Node ≥ 22\.5/);
  assert.equal(effectiveRag('light', old), 'npc'); assert.equal(effectiveRag('semantic', old), 'npc');
  assert.equal(effectiveRag('light', { nodeVersion: '22.5.0', sqliteFts: true, embeddings: false }), 'light');
  assert.equal(ragOptions(null).filter((x) => !x.enabled).length, 2);
});

test('badge : vert « Mémoire Vérifiée », rouge « Fichier Altéré », gris sans fichier', () => {
  assert.deepEqual([memoryBadge({ ok: true, sessions: 2, messages: 8 }).color, memoryBadge({ ok: true }).label], ['green', 'Mémoire Vérifiée']);
  assert.deepEqual([memoryBadge({ ok: false, error: 'x' }).color, memoryBadge({ ok: false }).label], ['red', 'Fichier Altéré']);
  assert.equal(memoryBadge(null).color, 'gray');
});

test('valise : un fichier altéré n\'est JAMAIS importé ; un export qui ne se vérifie pas n\'est pas remis', async () => {
  const b = new MockBackend();
  const good = await exportValise(b); assert.equal(good.badge.color, 'green'); assert.ok(good.bytes);
  const bad = await importValise(b, new TextEncoder().encode('n importe quoi'));
  assert.equal(bad.badge.label, 'Fichier Altéré'); assert.equal(b.imported.length, 0);
  const ok = await importValise(b, good.bytes!); assert.equal(ok.imported!.messagesAdded, 2); assert.equal(b.imported.length, 1);
  b.verifyMar = async () => ({ ok: false, error: 'corrompu' });
  assert.equal((await exportValise(b)).bytes, undefined);
});

test('contrôleur : l\'interrupteur renvoie l\'état RÉEL (échec → retombe sur OFF), mode RAG repli, réglages persistés', async () => {
  const st = mem(); const b = new MockBackend({ nodeVersion: '18.20.0', sqliteFts: false, embeddings: false });
  const c = new Controller(b, st);
  assert.equal((await c.setProxy(true)).running, true); assert.equal(b.lastConfig!.rag, 'npc', 'Léger indisponible → repli sur un mode disponible');
  assert.equal(c.settings.proxyOn, true); assert.equal(loadSettings(st).proxyOn, true);
  assert.equal((await c.setProxy(false)).running, false); assert.equal(loadSettings(st).proxyOn, false);
  const f = new Controller(new MockBackend(undefined, 'port occupé'), mem());
  const r = await f.setProxy(true); assert.equal(r.running, false); assert.equal(r.error, 'port occupé'); assert.equal(f.settings.proxyOn, false);
  c.configure({ upstreamUrl: 'http://evil' }); assert.equal(c.settings.upstreamUrl, 'http://evil'); c.configure({ upstreamUrl: 'pas une url' }); assert.equal(c.settings.upstreamUrl, DEFAULT_SETTINGS.upstreamUrl);
  c.setAuto(true); c.setWindow(0); assert.equal(c.settings.autoWindow, false);
  c.configure({ npcEntityId: 'a' }); c.setRag('npc'); await c.setProxy(true);
  assert.equal(b.lastConfig!.npcEntityId, 'a');
});

/** Canal en mémoire entre NodeMobileBackend et le gestionnaire (même forme que capacitor-nodejs). */
function wired(handle: (r: unknown) => Promise<unknown>, opts: { drop?: boolean } = {}): NodeChannel {
  const ls = new Map<string, (p: unknown) => void>();
  return { on: (e, l) => void ls.set(e, l), send: async (e, p) => { if (opts.drop) return; if (e === 'mar:req') { const res = await handle(p); queueMicrotask(() => ls.get('mar:res')!(JSON.parse(JSON.stringify(res)))); } } };
}

test('moteur embarqué (vrai SDK) : proxy, export, vérification, import, via le protocole du canal', async () => {
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'andA-')), dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'andB-'));
  const upstream = http.createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ id: 'x', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'réponse du moteur' }, finish_reason: 'stop' }] })); }); });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const up = `http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`;
  const A = new NodeMobileBackend(wired(createHandler(sdk, dirA, { nodeVersion: '18.20.0', sqliteAvailable: false })));
  const B = new NodeMobileBackend(wired(createHandler(sdk, dirB, { nodeVersion: '18.20.0', sqliteAvailable: false })));
  try {
    assert.deepEqual(await A.capabilities(), { nodeVersion: '18.20.0', sqliteFts: false, embeddings: false });
    await assert.rejects(A.startProxy({ port: 80, upstreamUrl: up, windowSize: 4000, autoWindow: false, rag: 'npc', kvAccel: false }), /port invalide/);
    await assert.rejects(A.startProxy({ port: 18090, upstreamUrl: up, windowSize: 4000, autoWindow: false, rag: 'light', kvAccel: false }), /node:sqlite absent/);
    const st = await A.startProxy({ port: 0 + 18091, upstreamUrl: up, windowSize: 4000, autoWindow: true, rag: 'npc', npcEntityId: 'pnj1', kvAccel: false });
    assert.equal(st.running, true); assert.equal(st.url, 'http://127.0.0.1:18091/v1');
    await assert.rejects(A.startProxy({ port: 18092, upstreamUrl: up, windowSize: 4000, autoWindow: false, rag: 'npc', npcEntityId: 'x', kvAccel: false }), /déjà démarré/);
    const r = await fetch(`${st.url}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'Bonjour PNJ' }] }) });
    assert.equal(r.status, 200); assert.equal(r.headers.get('x-mar-session'), 'pnj1', 'mode Jeu-PNJ : la session est l\'entité');
    assert.equal((await A.stopProxy()).running, false);
    // valise : export (A) → vérification → import (B) ; altération refusée ; pas d'écrasement
    const bytes = await A.exportMar();
    const v = await B.verifyMar(bytes); assert.equal(v.ok, true); assert.equal(v.sessions, 1);
    assert.equal((await B.importMar(bytes)).messagesAdded, 2);
    const tampered = Uint8Array.from(bytes); tampered[Math.floor(tampered.length / 2)] ^= 1;
    assert.equal((await B.verifyMar(tampered)).ok, false);
    assert.equal((await importValise(B, tampered)).badge.label, 'Fichier Altéré');
    assert.equal((await importValise(B, bytes)).badge.color, 'green', 'ré-import de la même mémoire : sans erreur ni doublon');
  } finally {
    await A.stopProxy().catch(() => {});
    upstream.closeAllConnections(); upstream.close();
    removeTree(dirA); removeTree(dirB);
  }
});

test('canal : méthode inconnue, délai dépassé, base64 aller-retour', async () => {
  const h = createHandler(sdk, fs.mkdtempSync(path.join(os.tmpdir(), 'andC-')), { sqliteAvailable: false });
  assert.deepEqual(await h({ id: 7, method: '__proto__' }), { id: 7, ok: false, error: 'méthode inconnue : __proto__' });
  assert.equal((await h({ id: 8, method: 'verifyMar', params: {} })).ok, false);
  const dead = new NodeMobileBackend(wired(async () => ({}), { drop: true }), 50);
  await assert.rejects(dead.proxyStatus(), (e: Error) => e instanceof BackendError && /n'a pas répondu/.test(e.message));
  const big = Uint8Array.from({ length: 100_000 }, (_, i) => i % 256);
  assert.deepEqual(fromBase64(toBase64(big)), big);
});

/** Canal bidirectionnel en mémoire : les événements du moteur (progression) arrivent sur le canal, comme avec le plugin. */
function duplex() {
  const ls = new Map<string, (p: unknown) => void>();
  let handle: (r: unknown) => Promise<unknown> = async () => ({});
  const channel: NodeChannel = {
    on: (e, l) => void ls.set(e, l),
    send: async (e, p) => { if (e === 'mar:req') { const res = await handle(JSON.parse(JSON.stringify(p))); queueMicrotask(() => ls.get('mar:res')!(JSON.parse(JSON.stringify(res)))); } },
  };
  const emit = (event: string, data: unknown) => ls.get(event)?.(JSON.parse(JSON.stringify(data)));
  return { channel, emit, bind: (h: (r: unknown) => Promise<unknown>) => { handle = h; } };
}

/** Dossier de modèle factice : un manifeste valide et un fichier listé (pas de poids : le chargeur est factice). */
function fakeModelDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'andModel-'));
  fs.writeFileSync(path.join(dir, 'config.json'), '{"fake":true}');
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    model: 'multilingual-e5-small', source: 'test', dtype: 'q8', dimensions: 384,
    prefixes: { query: 'query: ', passage: 'passage: ' }, files: [{ path: 'config.json', sha256: null }],
  }));
  return dir;
}

/** Chargeur factice : un vecteur déterministe de 384 dimensions par texte (même texte, même vecteur). Pas de vraie sémantique. */
const fakeLoader = async () => async (inputs: string[]) => ({
  tolist: () => inputs.map((t) => Array.from({ length: 384 }, (_, i) => ((t.charCodeAt(i % t.length) || 1) * (i + 1)) % 97 / 97 + 0.01)),
});

test('recherche sémantique embarquée (vrai SDK, chargeur factice) : capacité, démarrage, indexation avec progression', async () => {
  const model = fakeModelDir();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'andSem-'));
  const upstream = http.createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ id: 'x', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'réponse' }, finish_reason: 'stop' }] })); }); });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const up = `http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`;
  const d = duplex();
  const handler = createHandler(sdk, dir, { nodeVersion: '18.20.0', sqliteAvailable: false, modelDir: model, embeddingsLoader: fakeLoader, emit: d.emit });
  d.bind(handler);
  const B = new NodeMobileBackend(d.channel);
  try {
    assert.equal((await B.capabilities()).embeddings, true, 'modèle présent : le mode sémantique est annoncé');
    assert.deepEqual(await B.ragStatus(), { indexed: 0, invalid: false, reason: null, bytes: 0 }, 'index vide au départ');
    const st = await B.startProxy({ port: 18093, upstreamUrl: up, windowSize: 4000, autoWindow: false, rag: 'semantic', kvAccel: false });
    assert.equal(st.running, true);
    const r = await fetch(`${st.url}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'Mon budget annuel de financement' }] }) });
    assert.equal(r.status, 200); await r.text();
    assert.equal((await B.stopProxy()).running, false);
    const seen: Array<{ done: number; total: number }> = [];
    const res = await B.ragIndex((p) => seen.push(p));
    assert.ok(res.indexed >= 1, `au moins un passage indexé (reçu : ${JSON.stringify(res)})`);
    assert.ok(seen.length >= 1, 'la progression est remontée à l\'interface');
    const last = seen[seen.length - 1];
    assert.equal(last.done, last.total, 'la dernière progression est complète');
    const after = await B.ragStatus();
    assert.ok(after.indexed >= 1); assert.ok(after.bytes > 0); assert.equal(after.invalid, false);
    assert.equal((await B.ragIndex()).indexed, 0, 'une seconde indexation ne recalcule rien');
  } finally {
    await B.stopProxy().catch(() => {});
    upstream.closeAllConnections(); upstream.close();
    removeTree(dir); removeTree(model);
  }
});

test('recherche sémantique absente : refus clair, jamais un faux « activé »', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'andNoModel-'));
  const none = createHandler(sdk, path.join(dir, 'a'), { sqliteAvailable: false });
  const empty = createHandler(sdk, path.join(dir, 'b'), { sqliteAvailable: false, modelDir: path.join(dir, 'absent') });
  try {
    assert.equal(((await none({ id: 1, method: 'capabilities' })) as { result: { embeddings: boolean } }).result.embeddings, false);
    assert.equal(((await empty({ id: 2, method: 'capabilities' })) as { result: { embeddings: boolean } }).result.embeddings, false, 'dossier sans manifeste : absent');
    const start = await none({ id: 3, method: 'startProxy', params: { port: 18094, upstreamUrl: 'http://127.0.0.1:9/v1', windowSize: 4000, autoWindow: false, rag: 'semantic', kvAccel: false } }) as { ok: boolean; error: string };
    assert.equal(start.ok, false); assert.match(start.error, /n'est pas installé dans cette version/);
    const idx = await none({ id: 4, method: 'ragIndex', params: {} }) as { ok: boolean; error: string };
    assert.equal(idx.ok, false); assert.match(idx.error, /n'est pas installé/);
    const status = await empty({ id: 5, method: 'ragStatus', params: {} }) as { ok: boolean };
    assert.equal(status.ok, false);
  } finally {
    removeTree(dir);
  }
});

test('RAG Android : le mode sémantique suit le modèle embarqué ; libellés de l\'index sans jargon', () => {
  assert.equal(ragOptions({ nodeVersion: '24.5.0', sqliteFts: true, embeddings: true })[1].enabled, true);
  // Repli : sans le modèle dans le paquet, la demande « Sémantique » retombe sur la recherche par mots (FTS5), jamais sur un mode grisé.
  assert.equal(effectiveRag('semantic', { nodeVersion: '24.5.0', sqliteFts: true, embeddings: false }), 'light');
  assert.match(ragOptions({ nodeVersion: '24.5.0', sqliteFts: true, embeddings: false })[1].reason!, /recherche par mots/);
  assert.equal(indexSummary({ indexed: 0, invalid: false, bytes: 0 }), "Rien n'est encore indexé. Cliquez sur « Indexer ».");
  assert.equal(indexSummary({ indexed: 12, invalid: false, bytes: 2 * 1048576 }), '12 passage(s) indexé(s) · 2.0 Mo sur ce téléphone');
  assert.match(indexSummary({ indexed: 3, invalid: true, bytes: 0 }), /autre modèle/);
  assert.equal(progressLabel({ done: 0, total: 0 }), 'Rien à indexer');
  assert.equal(progressLabel({ done: 3, total: 10 }), '3 / 10 passages');
  assert.match(SEMANTIC_INFO, /~118 Mo · 0 réseau · 384 dim/);
  assert.doesNotMatch(SEMANTIC_INFO + indexSummary({ indexed: 1, invalid: false, bytes: 1 }), /embedding|vecteur/i, 'pas de jargon dans les textes visibles');
});
