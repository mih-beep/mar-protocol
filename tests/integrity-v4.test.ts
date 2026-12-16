import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { MARAgent, MARContentStore, MARMediaStore, marExportFile, marMediaMessage, marReadFile, marSyncTab, marVerifyFile, zipRead, zipWrite } from '../src/index.js';

// Empreinte d'intégrité v4 : chaque champ sémantique du manifeste est couvert, et un fichier v4 ne se relit pas avec l'algorithme v2/v3.
const now = new Date('2026-12-16T10:00:00Z');
const FIX = path.join(process.cwd(), 'tests', 'fixtures', 'legacy');
const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'mar-v4-'));

/** Un tour sans média. */
function plainStore(): MARContentStore {
  const store = new MARContentStore();
  const agent = new MARAgent({ onSeal: store.onSeal });
  marSyncTab(agent, store, 'default');
  agent.addMessage('default', JSON.stringify({ role: 'user', content: 'question' }));
  agent.addMessage('default', JSON.stringify({ role: 'assistant', content: 'réponse' }));
  agent.createMemoryCheckpoint('default', 'tour');
  return store;
}

/** Un tour avec un média : le manifeste porte alors `media[]` (mime et name compris). */
async function mediaExport(): Promise<Buffer> {
  const media = new MARMediaStore(tmp());
  const ref = media.put(Buffer.from([1, 2, 3, 4, 5]), { mime: 'image/png', name: 'a.png' });
  const store = new MARContentStore();
  const agent = new MARAgent({ onSeal: store.onSeal });
  marSyncTab(agent, store, 'default');
  agent.addMessage('default', JSON.stringify({ role: 'user', content: 'voir l\'image' }));
  agent.addMessage('default', marMediaMessage('assistant', 'voici', [ref]));
  agent.createMemoryCheckpoint('default', 'image');
  return (await marExportFile(store, { sessions: 'all', media, includeMedia: true, now })).bytes;
}

/** Réécrit le manifeste puis re-scelle l'archive : un attaquant peut le faire, seul le hash signé et la signature tiennent. */
function withManifest(bytes: Buffer, edit: (m: Record<string, any>) => void): Buffer {
  const entries = zipRead(bytes);
  const m = JSON.parse(entries.get('manifest.json')!.toString('utf8')) as Record<string, any>;
  edit(m);
  return zipWrite([
    { name: 'manifest.json', data: Buffer.from(JSON.stringify(m, null, 1), 'utf8') },
    ...[...entries].filter(([name]) => name !== 'manifest.json').map(([name, data]) => ({ name, data }))
  ]);
}

function refusal(bytes: Buffer): string {
  const v = marVerifyFile(bytes);
  if (v.ok) assert.fail('le fichier altéré a été accepté');
  return v.error;
}

test('export : version d\'intégrité 4 par défaut, vérifiable', async () => {
  const r = await marExportFile(plainStore(), { sessions: 'all', now });
  assert.equal(r.manifest.integrityVersion, 4);
  assert.equal(r.manifest.version, 2);
  assert.equal(marVerifyFile(r.bytes).ok, true);
});

test('v4 : chaque champ sémantique est couvert (mutation champ par champ)', async () => {
  const bytes = await mediaExport();
  assert.equal(marVerifyFile(bytes).ok, true, 'base intacte');
  const mutations: [string, (m: Record<string, any>) => void][] = [
    ['sessions[].linked', (m) => { m.sessions[0].linked = true; }],
    ['sessions[].head.depth', (m) => { m.sessions[0].head.depth += 1; }],
    ['sessions[].checkpoints', (m) => { m.sessions[0].checkpoints += 1; }],
    ['media[].mime', (m) => { m.media[0].mime = 'image/jpeg'; }],
    ['media[].name', (m) => { m.media[0].name = 'autre.png'; }],
    ['media[].included', (m) => { m.media[0].included = !m.media[0].included; }],
    ['exportedAt', (m) => { m.exportedAt = '2030-01-01T00:00:00.000Z'; }]
  ];
  for (const [field, edit] of mutations) assert.match(refusal(withManifest(bytes, edit)), /altéré/, field);
});

test('v4 : rétrogradation refusée (marqueur retiré, ou champ modifié avec marqueur retiré)', async () => {
  const bytes = await mediaExport();
  assert.match(refusal(withManifest(bytes, (m) => { delete m.integrityVersion; })), /altéré/, 'marqueur retiré');
  assert.match(refusal(withManifest(bytes, (m) => { delete m.integrityVersion; m.media[0].name = 'x.png'; })), /altéré/, 'marqueur retiré et nom modifié');
});

test('version d\'intégrité inconnue refusée, avec un message humain', async () => {
  const bytes = await mediaExport();
  for (const v of [5, '4', 0]) assert.match(refusal(withManifest(bytes, (m) => { m.integrityVersion = v; })), /Version d'intégrité inconnue/, String(v));
});

test('champs inattendus refusés (manifeste, session, média, linked)', async () => {
  const bytes = await mediaExport();
  assert.match(refusal(withManifest(bytes, (m) => { m.extra = 1; })), /champ inconnu/, 'manifeste');
  assert.match(refusal(withManifest(bytes, (m) => { m.sessions[0].extra = 1; })), /champ inconnu/, 'session');
  assert.match(refusal(withManifest(bytes, (m) => { m.media[0].extra = 1; })), /champ inconnu/, 'média');
  assert.match(refusal(withManifest(bytes, (m) => { m.sessions[0].linked = false; })), /altéré/, 'linked: false');
});

test('fichiers v2 et v3 écrits par le code précédent : lisibles, sans champ d\'intégrité', () => {
  for (const [name, version] of [['v2-sans-kv.mar', 2], ['v3-kv-empreinte.mar', 3], ['v3-kv-embarque.mar', 3]] as const) {
    const bytes = fs.readFileSync(path.join(FIX, name));
    assert.equal(marVerifyFile(bytes).ok, true, name);
    const m = JSON.parse(zipRead(bytes).get('manifest.json')!.toString('utf8')) as Record<string, unknown>;
    assert.equal(m.version, version, name);
    assert.equal(m.integrityVersion, undefined, name);
  }
  assert.equal(marReadFile(fs.readFileSync(path.join(FIX, 'v3-kv-embarque.mar'))).kvFiles.size, 1);
});

test('fichiers v2 existants : une altération de compteur reste détectée', () => {
  const bytes = fs.readFileSync(path.join(FIX, 'v2-sans-kv.mar'));
  assert.match(refusal(withManifest(bytes, (m) => { m.sessions[0].checkpoints += 1; })), /altéré/);
});
