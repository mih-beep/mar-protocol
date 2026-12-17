// Tests du journal moteur et du démarrage Node (logique pure, sans Android).
// Lancement : depuis la racine du dépôt, après `npm ci` : node --import tsx --test app-android/test/journal.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { EVENTS_MAX, JS_ERRORS_MAX, Journal, MAR_PREFIX, NODE_DIR, captureJsErrors, consoleLine, diagnosticText, errorReport, formatLine, isExpert, redact, setExpert, summarizeMessage, oneLine, RingBuffer, type JournalType } from '../src/logic/journal.js';
import { nodejsChannel, startNodejs, type NodejsPluginLike } from '../src/backend/nodemobile.js';

const fixedClock = () => new Date('2026-12-17T10:00:00.000Z');
const silent = () => ({ out: (_line: string) => {}, clock: fixedClock });

interface FakeOptions { startError?: unknown; readyAfterStart?: boolean; isReadyValue?: boolean }
function fakePlugin(opts: FakeOptions = {}) {
  const listeners: Record<'message' | 'ready', Array<(e: unknown) => void>> = { message: [], ready: [] };
  const plugin: NodejsPluginLike & { listeners: typeof listeners } = {
    listeners,
    async start() {
      if (opts.startError !== undefined) throw opts.startError;
      if (opts.readyAfterStart) for (const l of listeners.ready) l({});
      return {};
    },
    async isReady() { return { ready: opts.isReadyValue ?? false }; },
    async send() { return {}; },
    async addListener(name, l) { listeners[name].push(l); return {}; },
  };
  return plugin;
}

test('ligne du journal : horodatage, type, contenu, sur une seule ligne', () => {
  assert.equal(formatLine({ at: '2026-12-17T10:00:00.000Z', type: 'ready', content: 'ok' }), '2026-12-17T10:00:00.000Z ready ok');
  const j = new Journal(silent());
  const e = j.add('message', 'première ligne\nseconde   ligne');
  assert.equal(e.content, 'première ligne seconde ligne');
  assert.ok(!e.content.includes('\n'));
});

test('chaque ligne envoyée à la console commence par le préfixe [MAR]', () => {
  const types: JournalType[] = ['start', 'ready', 'message', 'error', 'js-error', 'info'];
  for (const type of types) {
    const line = consoleLine({ at: 'x', type, content: 'détail' });
    assert.ok(line.startsWith(`${MAR_PREFIX} ${type}: `), line);
  }
  assert.equal(MAR_PREFIX, '[MAR]');
  const out: string[] = [];
  const j = new Journal({ ...silent(), out: (l) => out.push(l) });
  j.add('start', 'appel de Nodejs.start()');
  assert.deepEqual(out, ['[MAR] start: appel de Nodejs.start()']);
});

test('le journal garde les 20 derniers événements et les 10 dernières erreurs de page', () => {
  assert.equal(EVENTS_MAX, 20);
  assert.equal(JS_ERRORS_MAX, 10);
  const j = new Journal(silent());
  for (let i = 0; i < 25; i++) j.add('message', `m${i}`);
  for (let i = 0; i < 12; i++) j.add('js-error', `e${i}`, 'js');
  const events = j.events.list();
  assert.equal(events.length, 20);
  assert.equal(events[0].content, 'm5');
  assert.equal(events[19].content, 'm24');
  const errs = j.jsErrors.list();
  assert.equal(errs.length, 10);
  assert.equal(errs[0].content, 'e2');
  assert.equal(errs[9].content, 'e11');
});

test('RingBuffer ne dépasse jamais sa capacité', () => {
  const r = new RingBuffer<number>(3);
  for (let i = 1; i <= 7; i++) r.push(i);
  assert.deepEqual(r.list(), [5, 6, 7]);
});

test('texte copié : une ligne par événement, dans l\'ordre chronologique', () => {
  let t = 0;
  const j = new Journal({ out: () => {}, clock: () => new Date(Date.UTC(2026, 11, 17, 10, 0, t++)) });
  j.add('start', 'premier');
  j.add('js-error', 'erreur de page', 'js');
  j.add('ready', 'troisième');
  const lines = j.text().split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[0], / start premier$/);
  assert.match(lines[1], / js-error erreur de page$/);
  assert.match(lines[2], / ready troisième$/);
});

test('les secrets n\'entrent jamais dans le journal ni dans son texte copié', () => {
  const j = new Journal({ ...silent(), secrets: () => ['hunter2hunter2'] });
  j.add('info', 'clé utilisée : hunter2hunter2');
  j.setEngine({ startError: 'refus avec hunter2hunter2' });
  assert.ok(!j.text().includes('hunter2'));
  assert.equal(j.diagnostic().startError, 'refus avec [masqué]');
});

test('redact masque les secrets exacts, les clés sk- et les jetons Bearer', () => {
  assert.equal(redact('x MYSECRET y sk-ABCDEF123456 Bearer tok.en-1', ['MYSECRET']), 'x [masqué] y sk-[masqué] Bearer [masqué]');
  assert.equal(redact('court', ['ab']), 'court', 'un secret de moins de 4 caractères n\'est pas masqué (faux positifs)');
});

test('résumé d\'un message : identifiant et statut pour une réponse, noms de champs sinon, jamais les valeurs', () => {
  assert.equal(summarizeMessage('mar:res', { id: 4, ok: true, result: { secret: 'SECRET-VALUE' } }), 'mar:res id=4 ok=true');
  assert.equal(summarizeMessage('mar:res', { id: 5, ok: false, error: 'boom' }), 'mar:res id=5 ok=false erreur=boom');
  assert.equal(summarizeMessage('mar:ready', { node: '24.5.0' }), 'mar:ready node=24.5.0');
  assert.equal(summarizeMessage('mar:error', { kind: 'uncaughtException', message: 'pff' }), 'mar:error uncaughtException : pff');
  const other = summarizeMessage('autre', { a: 'VALEUR', b: 2 });
  assert.equal(other, 'autre champs=a,b');
  assert.ok(!other.includes('VALEUR'));
});

test('diagnostic : nodeDir correspond à capacitor.config.json', () => {
  const config = JSON.parse(fs.readFileSync(new URL('../capacitor.config.json', import.meta.url), 'utf8'));
  assert.equal(config.plugins.Nodejs.nodeDir, NODE_DIR);
});

test('diagnostic : texte lisible, état et nodeDir présents', () => {
  const j = new Journal(silent());
  const text = diagnosticText(j.diagnostic());
  assert.ok(text.includes('État du moteur : non démarré'));
  assert.ok(text.includes(`Dossier du moteur (nodeDir) : ${NODE_DIR}`));
  assert.ok(text.includes('Erreur à start() : aucune'));
});

test('rapport d\'erreur : message masqué, diagnostic et fin du journal', () => {
  const j = new Journal({ ...silent(), secrets: () => ['hunter2hunter2'] });
  j.add('start', 'appel de Nodejs.start()');
  const report = errorReport('refus hunter2hunter2', j);
  assert.ok(report.startsWith("Le moteur Node.js n'a pas démarré."));
  assert.ok(report.includes('Message : refus [masqué]'));
  assert.ok(report.includes('État du moteur'));
  assert.ok(report.includes(' start appel de Nodejs.start()'));
  assert.ok(!report.includes('hunter2'));
});

test('mode expert : mémorisé localement, désactivé par défaut', () => {
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } };
  assert.equal(isExpert(storage), false);
  setExpert(storage, true);
  assert.equal(isExpert(storage), true);
  setExpert(storage, false);
  assert.equal(isExpert(storage), false);
});

test('erreurs de page : erreur JavaScript et promesse rejetée sont journalisées', () => {
  const j = new Journal(silent());
  const handlers = new Map<string, (ev: unknown) => void>();
  captureJsErrors({ addEventListener: (type, l) => { handlers.set(type, l); } }, j);
  handlers.get('error')!({ message: 'Uncaught TypeError', filename: 'main.js', lineno: 12 });
  handlers.get('unhandledrejection')!({ reason: new Error('réseau coupé') });
  const errs = j.jsErrors.list();
  assert.equal(errs.length, 2);
  assert.ok(errs.every((e) => e.type === 'js-error'));
  assert.ok(errs[0].content.includes('main.js:12'));
  assert.ok(errs[1].content.includes('réseau coupé'));
  assert.equal(j.events.list().length, 0, 'les erreurs de page restent séparées du journal moteur');
});

test('oneLine borne la longueur', () => {
  const long = oneLine('a'.repeat(500), 50);
  assert.equal(long.length, 50);
  assert.ok(long.endsWith('…'));
});

test('démarrage : « ready » reçu après start() → état ready_recu, étapes journalisées', async () => {
  const j = new Journal(silent());
  await startNodejs(fakePlugin({ readyAfterStart: true, isReadyValue: false }), { journal: j, timeoutMs: 1000 });
  assert.equal(j.diagnostic().state, 'ready_recu');
  assert.deepEqual(j.events.list().map((e) => e.type), ['start', 'ready']);
  assert.equal(j.diagnostic().pluginPresent, true);
});

test('démarrage : isReady() vrai tout de suite → pas d\'attente', async () => {
  const j = new Journal(silent());
  await startNodejs(fakePlugin({ isReadyValue: true }), { journal: j, timeoutMs: 1000 });
  assert.equal(j.diagnostic().state, 'ready_recu');
  assert.deepEqual(j.events.list().map((e) => e.type), ['start']);
});

test('démarrage : erreur de start() → rejet, état erreur_start, message conservé', async () => {
  const j = new Journal(silent());
  await assert.rejects(startNodejs(fakePlugin({ startError: new Error('ouverture impossible') }), { journal: j }), /ouverture impossible/);
  assert.equal(j.diagnostic().state, 'erreur_start');
  assert.equal(j.diagnostic().startError, 'ouverture impossible');
  assert.ok(j.events.list().some((e) => e.type === 'error'));
});

test('démarrage : erreur sans Error (objet { message }) : le message reste lisible', async () => {
  const j = new Journal(silent());
  await assert.rejects(startNodejs(fakePlugin({ startError: { message: 'plugin refusé' } }), { journal: j }));
  assert.equal(j.diagnostic().startError, 'plugin refusé');
});

test('démarrage : NODE_ALREADY_RUNNING n\'est pas une erreur', async () => {
  const j = new Journal(silent());
  const already = Object.assign(new Error('déjà lancé'), { code: 'NODE_ALREADY_RUNNING' });
  await startNodejs(fakePlugin({ startError: already, isReadyValue: true }), { journal: j, timeoutMs: 1000 });
  assert.equal(j.diagnostic().state, 'ready_recu');
  assert.ok(j.events.list().some((e) => e.type === 'info'));
  assert.ok(!j.events.list().some((e) => e.type === 'error'));
});

test('démarrage : pas de « ready » dans le délai → rejet, état delai_depasse', async () => {
  const j = new Journal(silent());
  await assert.rejects(startNodejs(fakePlugin({ isReadyValue: false }), { journal: j, timeoutMs: 20 }), /ne répond pas après/);
  assert.equal(j.diagnostic().state, 'delai_depasse');
});

test('canal : réponses et erreurs du moteur sont relayées, leurs valeurs ne sortent pas dans le journal', () => {
  const j = new Journal(silent());
  const plugin = fakePlugin();
  const ch = nodejsChannel(plugin, j);
  const received: unknown[] = [];
  ch.on('mar:res', (p) => received.push(p));
  for (const l of plugin.listeners.message) {
    l({ eventName: 'mar:res', args: [{ id: 3, ok: true, result: { apiKey: 'sk-SECRETVALUE123' } }] });
    l({ eventName: 'mar:error', args: [{ kind: 'uncaughtException', message: 'bloqué' }] });
    l({ eventName: 'mar:ready', args: [{ node: '24.5.0' }] });
  }
  assert.equal((received[0] as { id: number }).id, 3, 'le listener reçoit la charge utile (forme tableau acceptée)');
  const text = j.text();
  assert.ok(text.includes('mar:res id=3 ok=true'));
  assert.ok(text.includes('mar:error uncaughtException : bloqué'));
  assert.ok(!text.includes('SECRETVALUE'));
  assert.equal(j.diagnostic().nodeVersion, '24.5.0');
  assert.equal(j.events.list().find((e) => e.content.startsWith('mar:error'))?.type, 'error');
});

test('canal : une valeur seule (sans tableau) est reçue telle quelle', () => {
  const plugin = fakePlugin();
  const ch = nodejsChannel(plugin);
  let got: unknown;
  ch.on('mar:res', (p) => { got = p; });
  for (const l of plugin.listeners.message) l({ eventName: 'mar:res', args: { id: 9, ok: true } });
  assert.deepEqual(got, { id: 9, ok: true });
});
