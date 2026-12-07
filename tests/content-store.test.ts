import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MARContentStore, ContentStoreError } from '../src/content-store.js';
import { marCreateCheckpoint, marHash, marMerkleRoot, type MARCheckpoint } from '../src/mar-core.js';

function seal(store: MARContentStore, sessionId: string, messages: string[]) {
  const root = marMerkleRoot(messages.map((m) => marHash(m)));
  const cp = marCreateCheckpoint(sessionId, 0, null, root, 'test');
  store.onSeal(cp, messages);
  return cp;
}

test('contentOf rend le contenu scellé, et undefined s’il est absent', () => {
  const s = new MARContentStore();
  const cp = seal(s, 'tab:1', ['bonjour']);
  assert.deepEqual(s.contentOf(cp.hash), ['bonjour']);
  assert.equal(s.contentOf('f'.repeat(64)), undefined);
});

test('contentOf revérifie le contenu : une altération interne lève ContentStoreError', () => {
  const s = new MARContentStore();
  const cp = seal(s, 'tab:1', ['bonjour']);
  (s as any).sealed.set(cp.hash, ['falsifié']); // altération simulée dans la mémoire du store
  assert.throws(
    () => s.contentOf(cp.hash),
    (e: unknown) => e instanceof ContentStoreError && /contenu altéré/.test((e as Error).message)
  );
});

/** Scelle la genèse d'une session liée à la tête `parentSessionHash`. */
function sealLinked(store: MARContentStore, sessionId: string, messages: string[], parentSessionHash: string) {
  const root = marMerkleRoot(messages.map((m) => marHash(m)));
  const cp = marCreateCheckpoint(sessionId, 0, null, root, 'liée', parentSessionHash);
  store.onSeal(cp, messages);
  return cp;
}

test('fullHistory suit la liaison : messages de la session parente, puis ceux de l’enfant', () => {
  const s = new MARContentStore();
  const a = seal(s, 'A', ['a1', 'a2']);
  sealLinked(s, 'B', ['b1'], a.hash);
  assert.deepEqual(s.fullHistory('B'), ['a1', 'a2', 'b1']);
  assert.deepEqual(s.fullHistory('A'), ['a1', 'a2']);
});

test('fullHistory détecte un contenu de la session parente altéré', () => {
  const s = new MARContentStore();
  const a = seal(s, 'A', ['a1']);
  sealLinked(s, 'B', ['b1'], a.hash);
  (s as any).sealed.set(a.hash, ['falsifié']);
  assert.throws(() => s.fullHistory('B'), ContentStoreError);
});

test('importState : liaison sans tête parente refusée ; export JSON réimporté intact', () => {
  const s = new MARContentStore();
  const a = seal(s, 'A', ['a1']);
  const b = sealLinked(s, 'B', ['b1'], a.hash);
  const state = JSON.parse(JSON.stringify(s.exportState()));
  const orphan = { headHash: null, checkpoints: { [b.hash]: b }, pointers: { B: b.hash }, patches: { [b.hash]: ['b1'] } };
  assert.throws(() => new MARContentStore().importState(orphan), /maillon manquant/);
  const restored = new MARContentStore();
  restored.importState(state);
  assert.deepEqual(restored.fullHistory('B'), ['a1', 'b1']);
});

test('onSeal valide avant adoption : contenu ne correspondant pas à la preuve refusé, store intact', () => {
  const s = new MARContentStore();
  const cp = marCreateCheckpoint('A', 0, null, marMerkleRoot([marHash('vrai')]), 'x');
  assert.throws(() => s.onSeal(cp, ['faux']), ContentStoreError);
  assert.equal(s.headOf('A'), undefined);
  assert.equal(s.contentOf(cp.hash), undefined);
});

test('onSeal refuse un checkpoint altéré, un contenu non textuel et un objet nul', () => {
  const s = new MARContentStore();
  const msgs = ['m'];
  const cp = marCreateCheckpoint('A', 0, null, marMerkleRoot([marHash('m')]), 'x');
  assert.throws(() => s.onSeal({ ...cp, summary: 'falsifié' }, msgs), ContentStoreError);
  assert.throws(() => s.onSeal(cp, [42 as unknown as string]), ContentStoreError);
  assert.throws(() => s.onSeal(null as unknown as MARCheckpoint, msgs), ContentStoreError);
  assert.equal(s.headOf('A'), undefined);
});

test('onSeal : objets d’origine modifiables sans effet, rendus gelés', () => {
  const s = new MARContentStore();
  const msgs = ['m1'];
  const cp = marCreateCheckpoint('A', 0, null, marMerkleRoot([marHash('m1')]), 'résumé');
  s.onSeal(cp, msgs);
  (cp as any).summary = 'modifié';   // objet d'origine
  msgs.push('intrus');                // tableau d'origine
  const head = s.headOf('A')!;
  assert.equal(head.summary, 'résumé');
  assert.deepEqual(s.contentOf(cp.hash), ['m1']);
  assert.throws(() => { (head as any).summary = 'x'; }, TypeError); // objet rendu : gelé
  assert.deepEqual(s.fullHistory('A'), ['m1']);
});

test('onSeal refuse une branche (seconde genèse dans la même session) sans modifier le store', () => {
  const s = new MARContentStore();
  const a = seal(s, 'A', ['a1']);
  const fork = marCreateCheckpoint('A', 0, null, marMerkleRoot([marHash('autre')]), 'fork');
  assert.throws(() => s.onSeal(fork, ['autre']), /branche refusée/);
  assert.equal(s.headOf('A')?.hash, a.hash);
  assert.deepEqual(s.fullHistory('A'), ['a1']);
});

test('onSeal refuse un maillon dont le parent n’est pas dans le store', () => {
  const s = new MARContentStore();
  const orphan = marCreateCheckpoint('A', 1, marHash('inconnu'), marMerkleRoot([marHash('m')]), 'o');
  assert.throws(() => s.onSeal(orphan, ['m']), /maillon manquant/);
  assert.equal(s.headOf('A'), undefined);
});

test('importState invalide : le store précédent reste intact', () => {
  const s = new MARContentStore();
  seal(s, 'A', ['a1']);
  const bad = JSON.parse(JSON.stringify(s.exportState()));
  const h = Object.keys(bad.checkpoints)[0];
  bad.patches[h] = ['falsifié'];
  assert.throws(() => s.importState(bad), ContentStoreError);
  assert.deepEqual(s.fullHistory('A'), ['a1']);
  assert.throws(() => s.importState({ headHash: null, checkpoints: { [h]: null }, pointers: {}, patches: {} } as any), ContentStoreError);
  assert.deepEqual(s.fullHistory('A'), ['a1']);
});

test('exportState : modifier l’export ne touche pas le store', () => {
  const s = new MARContentStore();
  const a = seal(s, 'A', ['a1']);
  const st = s.exportState();
  st.patches[a.hash].push('intrus');
  assert.throws(() => { (st.checkpoints[a.hash] as any).summary = 'x'; }, TypeError);
  assert.deepEqual(s.fullHistory('A'), ['a1']);
});

test('importState valide headHash : inconnu ou non textuel refusé, présent accepté', () => {
  const s = new MARContentStore();
  const a = seal(s, 'A', ['a1']);
  const st = JSON.parse(JSON.stringify(s.exportState()));
  st.headHash = 'f'.repeat(64);
  assert.throws(() => new MARContentStore().importState(st), /headHash absent/);
  st.headHash = 42;
  assert.throws(() => new MARContentStore().importState(st), ContentStoreError);
  st.headHash = a.hash;
  const ok = new MARContentStore();
  ok.importState(st);
  assert.deepEqual(ok.fullHistory('A'), ['a1']);
});
