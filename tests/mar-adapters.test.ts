import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MARLocal } from '../src/adapters/mar-local.js';
import { MARAgent } from '../src/adapters/mar-agent.js';
import { MARCheckpoint, marHash } from '../src/mar-core.js';

// ---------- MAR-Local ----------
test('MAR-Local : intégrité, pointers aller-retour', () => {
  const l = new MARLocal();
  l.indexFile('/doc', 'v1', 42);
  assert.deepEqual(l.retrieveFile('/doc', 'v1'), { verified: true, content: 'v1' });
  const bad: any = l.retrieveFile('/doc', 'v2');
  assert.equal(bad.verified, false);
  assert.equal(l.retrieveFile('/absent', ''), null);
  const l2 = new MARLocal();
  l2.loadPointers(l.toPointers());
  assert.equal((l2.retrieveFile('/doc', 'v1') as any).verified, true);
  assert.throws(() => l2.loadPointers({ '/x': 'pas-un-hash:1' }));
});

// ---------- MAR-Agent ----------
test('MAR-Agent : onSeal reçoit le contenu, tête vérifiable, RAM bornée', () => {
  const sealed: { cp: MARCheckpoint; msgs: readonly string[] }[] = [];
  const ag = new MARAgent({ modelFingerprint: marHash('qwen2.5-0.5b-q4'), onSeal: (cp, msgs) => sealed.push({ cp, msgs: [...msgs] }) });
  ag.addMessage('t', 'le code est 4242');
  const cp = ag.createMemoryCheckpoint('t', 'résumé');
  assert.deepEqual(sealed[0].msgs, ['le code est 4242']);
  assert.equal(ag.getHead('t')?.hash, cp.hash);
  ag.addMessage('t', 'nouveau message');
  assert.throws(() => ag.closeTab('t'), /non scellé/);
  ag.createMemoryCheckpoint('t', 'r2');
  assert.equal(ag.closeTab('t')?.depth, 1);
  assert.equal(ag.openTabCount(), 0);
});

test('MAR-Agent : onSeal qui échoue ne libère rien ; checkpoint vide refusé ; restoreTab vérifie', () => {
  const ag = new MARAgent({ onSeal: () => { throw new Error('disque plein'); } });
  ag.addMessage('t', 'm');
  assert.throws(() => ag.createMemoryCheckpoint('t', 's'), /disque plein/);
  assert.throws(() => ag.closeTab('t'), /non scellé/);
  assert.throws(() => new MARAgent().createMemoryCheckpoint('vide', 's'), /Rien à sceller/);

  const ok = new MARAgent();
  ok.addMessage('t', 'm');
  const head = ok.createMemoryCheckpoint('t', 's');
  const fresh = new MARAgent();
  fresh.restoreTab('t', head, (h) => (h === head.hash ? head : undefined));
  assert.equal(fresh.getHead('t')?.hash, head.hash);
  assert.throws(() => fresh.restoreTab('t', { ...head, summary: 'falsifié' }));
  assert.throws(() => fresh.restoreTab('autre', head));
});

test('MAR-Agent : 20 000 onglets inactifs évincés -> RAM libérée', () => {
  const ag = new MARAgent();
  for (let i = 0; i < 20000; i++) { ag.addMessage('t' + i, 'm'); ag.createMemoryCheckpoint('t' + i, 's'); ag.closeTab('t' + i); }
  assert.equal(ag.openTabCount(), 0);
});

test('MAR-Agent : liaison de session, uniquement sur la genèse de l’onglet', () => {
  const ag = new MARAgent();
  ag.addMessage('A', 'contexte A');
  const headA = ag.createMemoryCheckpoint('A', 'tête A');

  ag.linkSession('B', headA.hash);
  ag.addMessage('B', 'suite de la mémoire');
  const genB = ag.createMemoryCheckpoint('B', 'genèse B');
  assert.equal(genB.depth, 0);
  assert.equal(genB.parentHash, null);
  assert.equal(genB.parentSessionHash, headA.hash);

  ag.addMessage('B', 'encore');
  const nextB = ag.createMemoryCheckpoint('B', 'suite');
  assert.equal(nextB.parentHash, genB.hash);
  assert.equal(nextB.parentSessionHash, undefined);

  assert.throws(() => ag.linkSession('B', headA.hash), /déjà un checkpoint/);
  assert.throws(() => ag.linkSession('C', 'pas-un-hash'), /invalide/);
  ag.linkSession('C', headA.hash);
  assert.throws(() => ag.linkSession('C', headA.hash), /déjà lié/);
});

test('MAR-Agent : restoreTab suit la liaison et échoue si la session parente manque', () => {
  const store = new Map<string, MARCheckpoint>();
  const ag = new MARAgent({ onSeal: (cp) => store.set(cp.hash, cp) });
  ag.addMessage('A', 'a');
  const headA = ag.createMemoryCheckpoint('A', 'A');
  ag.linkSession('B', headA.hash);
  ag.addMessage('B', 'b');
  const headB = ag.createMemoryCheckpoint('B', 'B');

  const fresh = new MARAgent();
  fresh.restoreTab('B', headB, (h) => store.get(h));
  assert.equal(fresh.getHead('B')?.hash, headB.hash);
  assert.throws(() => new MARAgent().restoreTab('B', headB, () => undefined), /ALERTE INTEGRITÉ/);
});

test('MAR-Agent async : succès -> tête, profondeur et libération exacts', async () => {
  const seen: string[][] = [];
  const ag = new MARAgent({
    onSeal: async (_cp, msgs) => {
      await new Promise((r) => setTimeout(r, 5));
      seen.push([...msgs]);
    }
  });
  ag.addMessage('t', 'un');
  const c0 = await ag.createMemoryCheckpointAsync('t', 'premier');
  assert.equal(c0.depth, 0);
  assert.equal(ag.getHead('t')?.hash, c0.hash);
  ag.addMessage('t', 'deux');
  const c1 = await ag.createMemoryCheckpointAsync('t', 'second');
  assert.equal(c1.depth, 1);
  assert.equal(c1.parentHash, c0.hash);
  assert.deepEqual(seen, [['un'], ['deux']]);
  assert.equal(ag.closeTab('t')?.hash, c1.hash);
});

test('MAR-Agent async : échec du rappel -> rejet, tête inchangée, messages conservés', async () => {
  let fail = true;
  const ag = new MARAgent({
    onSeal: async () => {
      if (fail) throw new Error('disque plein');
    }
  });
  ag.addMessage('t', 'secret');
  await assert.rejects(ag.createMemoryCheckpointAsync('t', 's'), /disque plein/);
  assert.equal(ag.getHead('t'), null);
  assert.throws(() => ag.closeTab('t'), /1 message\(s\) non scellé/);
  fail = false;
  const cp = await ag.createMemoryCheckpointAsync('t', 's');
  assert.equal(cp.depth, 0);
  assert.equal(ag.closeTab('t')?.hash, cp.hash);
});

test('MAR-Agent async : message ajouté pendant un scellement -> pour le scellement suivant', async () => {
  const batches: string[][] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const ag = new MARAgent({
    onSeal: async (_cp, msgs) => {
      if (batches.length === 0) await gate;
      batches.push([...msgs]);
    }
  });
  ag.addMessage('t', 'a');
  const pending = ag.createMemoryCheckpointAsync('t', 'A');
  ag.addMessage('t', 'b');
  assert.throws(() => ag.createMemoryCheckpoint('t', 'sync'), /Scellement asynchrone en cours/);
  assert.throws(() => ag.closeTab('t'), /Scellement asynchrone en cours/);
  release();
  const c0 = await pending;
  assert.deepEqual(batches, [['a']]);
  assert.equal(c0.depth, 0);
  const c1 = await ag.createMemoryCheckpointAsync('t', 'B');
  assert.deepEqual(batches, [['a'], ['b']]);
  assert.equal(c1.depth, 1);
  assert.equal(ag.closeTab('t')?.hash, c1.hash);
});

test('MAR-Agent async : deux scellements concurrents -> sérialisés, chaque message scellé une seule fois', async () => {
  const batches: string[][] = [];
  const ag = new MARAgent({
    onSeal: async (_cp, msgs) => {
      await new Promise((r) => setTimeout(r, 2));
      batches.push([...msgs]);
    }
  });
  ag.addMessage('t', 'm1');
  const p1 = ag.createMemoryCheckpointAsync('t', 'p1');
  ag.addMessage('t', 'm2');
  const p2 = ag.createMemoryCheckpointAsync('t', 'p2');
  const [c1, c2] = await Promise.all([p1, p2]);
  assert.deepEqual(batches, [['m1'], ['m2']]);
  assert.equal(c1.depth, 0);
  assert.equal(c2.depth, 1);
  assert.equal(c2.parentHash, c1.hash);
});

test('MAR-Agent async : après un échec, le scellement suivant reprend tout sans perte ni doublon', async () => {
  let calls = 0;
  const sealed: string[][] = [];
  const ag = new MARAgent({
    onSeal: async (_cp, msgs) => {
      calls++;
      if (calls === 1) throw new Error('échec');
      sealed.push([...msgs]);
    }
  });
  ag.addMessage('t', 'x');
  const p1 = ag.createMemoryCheckpointAsync('t', 'p1');
  ag.addMessage('t', 'y');
  const p2 = ag.createMemoryCheckpointAsync('t', 'p2');
  await assert.rejects(p1, /échec/);
  const c2 = await p2;
  assert.deepEqual(sealed, [['x', 'y']]);
  assert.equal(c2.depth, 0);
  assert.equal(ag.closeTab('t')?.hash, c2.hash);
});

test('MAR-Agent : onSeal asynchrone refusé par createMemoryCheckpoint, tête et messages intacts', async () => {
  const ag = new MARAgent({ onSeal: async () => undefined });
  ag.addMessage('t', 'm');
  assert.throws(() => ag.createMemoryCheckpoint('t', 's'), /createMemoryCheckpointAsync/);
  assert.equal(ag.getHead('t'), null);
  assert.throws(() => ag.closeTab('t'), /1 message/);
});

test('MAR-Agent : restoreTab refuse de jeter des messages non scellés', () => {
  const ag = new MARAgent();
  ag.addMessage('t', 'm');
  const other = new MARAgent();
  other.addMessage('t', 'base');
  const head = other.createMemoryCheckpoint('t', 'base');
  assert.throws(() => ag.restoreTab('t', head), /non scellé/);
  assert.throws(() => ag.closeTab('t'), /1 message/);
});

test('MARLocal : loadPointers atomique -> une entrée invalide laisse l’index précédent intact', () => {
  const l = new MARLocal();
  l.indexFile('/doc', 'v1', 42);
  const before = l.toPointers();
  assert.throws(() => l.loadPointers({ '/ok': marHash('x') + ':7', '/bad': 'pas-un-pointeur' }), /Pointer invalide/);
  assert.deepEqual(l.toPointers(), before);
  assert.equal((l.retrieveFile('/doc', 'v1') as any).verified, true);
});

test('MARLocal : horodatages validés à l’indexation et au chargement, aller-retour exact', () => {
  const l = new MARLocal();
  assert.throws(() => l.indexFile('/a', 'x', -1), /Horodatage/);
  assert.throws(() => l.indexFile('/a', 'x', 1.5), /Horodatage/);
  assert.throws(() => l.indexFile('/a', 'x', Number.MAX_SAFE_INTEGER + 2), /Horodatage/);
  l.indexFile('/a', 'x', 1234567890123);
  const p = l.toPointers();
  const l2 = new MARLocal();
  l2.loadPointers(p);
  assert.deepEqual(l2.toPointers(), p);
  for (const bad of ['1e3', ' 12', '-1', '-5', '01', '1.5']) {
    assert.throws(() => new MARLocal().loadPointers({ '/a': `${marHash('x')}:${bad}` }), /Pointer invalide/, bad);
  }
});
