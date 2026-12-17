import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { removeTree, SESSION_RE, NEW_SESSION_RE, SessionNameError, assertNewSession, sessionCaseCollisions } from '../src/portable.js';
import { marCli, MARAgent, MARDiskStore, MARContentStore, marSyncTab, marExportFile, marImportFile, MARFileError, type MARCliIO, type MARStore } from '../src/index.js';
import { MARStorage } from '../src/mar-storage.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mar-names-'));

/** Une session, deux messages, un checkpoint : `tab` existe ensuite dans le store. */
function seal(store: MARStore, tab: string): void {
  const agent = new MARAgent({ onSeal: store.onSeal });
  marSyncTab(agent, store, tab);
  agent.addMessage(tab, JSON.stringify({ role: 'user', content: `q ${tab}` }));
  agent.addMessage(tab, JSON.stringify({ role: 'assistant', content: `r ${tab}` }));
  agent.createMemoryCheckpoint(tab, `tour ${tab}`);
}

function cli(argv: string[], cwd: string): Promise<{ code: number; out: string }> {
  let out = '';
  const io: MARCliIO = { out: (t) => { out += t; }, err: () => {}, env: {}, cwd };
  return marCli(argv, io).then((code) => ({ code, out }));
}

test('noms de session : lecture tolérante (casse mixte), création en minuscules seulement', () => {
  for (const ok of ['alice', 'Alice', 'a_b-1', 'x'.repeat(64)]) assert.ok(SESSION_RE.test(ok), ok);
  for (const bad of ['', 'x'.repeat(65), 'a b', '../etc', 'é']) assert.equal(SESSION_RE.test(bad), false, bad);
  assert.ok(NEW_SESSION_RE.test('alice'));
  assert.equal(NEW_SESSION_RE.test('Alice'), false);
});

test('création : nom minuscule sans collision accepté ; majuscule ou casse en conflit refusée ; rien renommé', () => {
  assert.doesNotThrow(() => assertNewSession('alice', ['bob']));
  assert.doesNotThrow(() => assertNewSession('alice', ['alice']), 'même nom : ce n\'est pas une création');
  assert.throws(() => assertNewSession('Alice', []), (e: unknown) => e instanceof SessionNameError && e.code === 'invalid');
  assert.throws(() => assertNewSession('alice', ['Alice']), (e: unknown) => e instanceof SessionNameError && e.code === 'case-collision');
  assert.throws(() => assertNewSession('alice', ['ALICE', 'bob']), (e: unknown) => e instanceof SessionNameError && e.code === 'case-collision');
  // Import d'un .mar ancien : le nom est gardé tel quel, seule la collision compte.
  assert.doesNotThrow(() => assertNewSession('Bob', [], { requireLowercase: false }));
  assert.throws(() => assertNewSession('alice', ['Alice'], { requireLowercase: false }), (e: unknown) => e instanceof SessionNameError && e.code === 'case-collision');
  assert.throws(() => assertNewSession('Bob', [], { requireLowercase: true }), (e: unknown) => e instanceof SessionNameError && e.code === 'invalid');
});

test('collisions : groupes de noms qui ne diffèrent que par la casse, lecture seule', () => {
  assert.deepEqual(sessionCaseCollisions(['alice', 'bob', 'Alice', 'ALICE', 'carol']), [['ALICE', 'Alice', 'alice']]);
  assert.deepEqual(sessionCaseCollisions(['a', 'b']), []);
});

test('une seule définition de SESSION_RE dans src/ et app/ (portable.ts)', () => {
  const roots = [new URL('../src/', import.meta.url), new URL('../app/', import.meta.url)];
  const defs: string[] = [];
  const walk = (dir: string): void => {
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, f.name);
      if (f.isDirectory()) walk(p);
      else if (f.name.endsWith('.ts') && /const SESSION_RE = /.test(fs.readFileSync(p, 'utf8'))) defs.push(f.name);
    }
  };
  for (const r of roots) walk(fileURLToPath(r));
  assert.deepEqual(defs, ['portable.ts']);
});

test('import .mar : une session absente s\'importe telle quelle ; une collision de casse est refusée sans rien écrire', async () => {
  const src = new MARContentStore();
  seal(src, 'alice');
  const { bytes } = await marExportFile(src, { sessions: ['alice'] });
  const vide = new MARContentStore();
  assert.equal((await marImportFile(bytes, { store: vide })).ok, true);
  assert.deepEqual(vide.tabs(), ['alice']);

  const cible = new MARContentStore();
  seal(cible, 'Alice');
  await assert.rejects(() => marImportFile(bytes, { store: cible }),
    (e: unknown) => e instanceof MARFileError && /autre casse/.test((e as Error).message));
  assert.deepEqual(cible.tabs(), ['Alice'], 'rien ajouté, rien renommé');

  const ancien = new MARContentStore();
  seal(ancien, 'Bob');
  const vieux = await marExportFile(ancien, { sessions: ['Bob'] });
  const neuf = new MARContentStore();
  assert.equal((await marImportFile(vieux.bytes, { store: neuf })).ok, true, 'un nom ancien reste importable');
  assert.deepEqual(neuf.tabs(), ['Bob']);
});

test('mar doctor : signale les collisions, ne renomme rien, code 1 ; sans collision, code 0', async () => {
  const cwd = tmp();
  try {
    const dir = path.join(cwd, 'memoire');
    const store = new MARDiskStore({ dir, durable: false });
    seal(store, 'alice'); seal(store, 'Alice'); seal(store, 'bob');

    const r = await cli(['doctor', '--dir', dir], cwd);
    assert.equal(r.code, 1);
    assert.match(r.out, /« Alice », « alice »/);
    assert.match(r.out, /Aucune session n'a été modifiée/);
    assert.deepEqual(new MARDiskStore({ dir, durable: false }).tabs().sort(), ['Alice', 'alice', 'bob'], 'aucune session renommée');

    const propre = path.join(cwd, 'propre');
    seal(new MARDiskStore({ dir: propre, durable: false }), 'alice');
    const ok = await cli(['doctor', '--dir', propre], cwd);
    assert.equal(ok.code, 0);
    assert.match(ok.out, /aucune collision/);

    const absent = await cli(['doctor', '--dir', path.join(cwd, 'absent')], cwd);
    assert.equal(absent.code, 0);
    assert.equal(fs.existsSync(path.join(cwd, 'absent')), false, 'rien créé');

    const aide = await cli(['doctor', '--help'], cwd);
    assert.equal(aide.code, 0);
    assert.match(aide.out, /mar doctor/);
  } finally { removeTree(cwd); }
});

test('mar doctor --app : lit sessions.json comme le serveur, signale la casse, ne modifie rien', async () => {
  const cwd = tmp();
  try {
    const app = path.join(cwd, 'app');
    fs.mkdirSync(app);
    const content = new MARContentStore();
    seal(content, 'alice'); seal(content, 'Alice');
    await new MARStorage(path.join(app, 'sessions.json'), { backup: true }).save(content.exportState());
    const avant = fs.readFileSync(path.join(app, 'sessions.json'), 'utf8');
    const fichiers = fs.readdirSync(app).sort();

    const r = await cli(['doctor', '--app', app], cwd);
    assert.equal(r.code, 1);
    assert.match(r.out, /store de l'application : sessions qui ne diffèrent que par la casse/);
    assert.match(r.out, /« Alice »/);
    assert.match(r.out, /« alice »/);
    assert.equal(fs.readFileSync(path.join(app, 'sessions.json'), 'utf8'), avant, 'sessions.json inchangé');
    assert.deepEqual(fs.readdirSync(app).sort(), fichiers, 'aucun fichier créé ni renommé');
  } finally { removeTree(cwd); }
});

test('mar doctor --app : store propre code 0 ; absent explicite non créé ; illisible code 1 sans réparation', async () => {
  const cwd = tmp();
  try {
    const propre = path.join(cwd, 'propre');
    fs.mkdirSync(propre);
    const content = new MARContentStore();
    seal(content, 'alice');
    await new MARStorage(path.join(propre, 'sessions.json'), { backup: true }).save(content.exportState());
    const ok = await cli(['doctor', '--app', propre], cwd);
    assert.equal(ok.code, 0);
    assert.match(ok.out, /store de l'application : 1 session, aucune collision/);

    const absent = path.join(cwd, 'absent');
    const none = await cli(['doctor', '--app', absent], cwd);
    assert.equal(none.code, 0);
    assert.match(none.out, /Aucun store d'application/);
    assert.equal(fs.existsSync(absent), false, 'rien créé');

    const casse = path.join(cwd, 'casse');
    fs.mkdirSync(casse);
    fs.writeFileSync(path.join(casse, 'sessions.json'), '{ pas du json');
    const bad = await cli(['doctor', '--app', casse], cwd);
    assert.equal(bad.code, 1);
    assert.match(bad.out, /illisible/);
    assert.equal(fs.readFileSync(path.join(casse, 'sessions.json'), 'utf8'), '{ pas du json', 'fichier non réparé');
    assert.equal(fs.existsSync(path.join(casse, 'sessions.json.bak')), false, 'pas de .bak créé');
  } finally { removeTree(cwd); }
});

test('mar doctor --app : principal illisible, relu depuis .bak, signalé (code 1)', async () => {
  const cwd = tmp();
  try {
    const app = path.join(cwd, 'app');
    fs.mkdirSync(app);
    const content = new MARContentStore();
    seal(content, 'alice');
    const storage = new MARStorage(path.join(app, 'sessions.json'), { backup: true });
    await storage.save(content.exportState());
    seal(content, 'bob');
    await storage.save(content.exportState()); // le second enregistrement écrit le .bak
    assert.equal(fs.existsSync(path.join(app, 'sessions.json.bak')), true, 'un .bak est écrit');
    fs.writeFileSync(path.join(app, 'sessions.json'), '{ abîmé');
    const r = await cli(['doctor', '--app', app], cwd);
    assert.equal(r.code, 1);
    assert.match(r.out, /sessions\.json\.bak/);
    assert.equal(fs.readFileSync(path.join(app, 'sessions.json'), 'utf8'), '{ abîmé', 'rien réécrit');
  } finally { removeTree(cwd); }
});
