import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  marHash, marDiff, marApplyDiff, marMerkleRoot, marCreateCheckpoint, marVerifyCheckpoint,
  marVerifyLink, marVerifyChain, MAR_ZERO_HASH, MARCheckpoint
} from '../src/mar-core.js';

const R = marHash('racine');

test('SHA-256 : vecteur de test connu', () => {
  assert.equal(marHash('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('marHash refuse les surrogates isolés (collision U+FFFD)', () => {
  assert.throws(() => marHash('a\uD800'), RangeError);
  assert.doesNotThrow(() => marHash('émoji 😀'));
});

test('Merkle : résiste à duplicate-leaf, sensible à l’ordre, feuille != nœud, rejette les non-hashes', () => {
  const l = ['a', 'b', 'c'].map(marHash);
  assert.notEqual(marMerkleRoot(l), marMerkleRoot([...l, l[2]]));
  assert.notEqual(marMerkleRoot([l[0], l[1]]), marMerkleRoot([l[1], l[0]]));
  assert.notEqual(marMerkleRoot([]), marMerkleRoot([MAR_ZERO_HASH]));
  assert.throws(() => marMerkleRoot(['pas-un-hash']));
});

test('Checkpoint : pas d’ambiguïté de séparateur ni null == "GENESIS"', () => {
  // Vecteur d'attaque historique ("a|1|P|2|Q|R|S" produit par deux tuples distincts) : fermé à la création
  assert.throws(() => marCreateCheckpoint('a', 1, 'P|2|Q', R, 'S'));
  assert.throws(() => marCreateCheckpoint('s', 0, 'GENESIS', R, 'x'));
  // Séparateurs dans sessionId / summary : encodage JSON, donc identités distinctes
  const h = marHash('parent');
  assert.notEqual(
    marCreateCheckpoint('a|1', 2, h, R, 'S').hash,
    marCreateCheckpoint('a', 1, h, R, '1|S').hash
  );
  assert.notEqual(marCreateCheckpoint('s', 0, null, R, 'x').hash, marCreateCheckpoint('s', 0, null, R, 'x ').hash);
});

test('Checkpoint : champs invalides rejetés à la création et à la vérification', () => {
  assert.throws(() => marCreateCheckpoint('s', NaN, null, R, 'x'));
  assert.throws(() => marCreateCheckpoint('s', 0, null, 'pas-hex', 'x'));
  assert.throws(() => marCreateCheckpoint('s', 1, null, R, 'x'));
  const cp = marCreateCheckpoint('s', 0, null, R, 'x');
  assert.equal(marVerifyCheckpoint(cp), true);
  assert.equal(marVerifyCheckpoint({ ...cp, summary: 'y' }), false);
  assert.equal(marVerifyCheckpoint({ ...cp, depth: NaN }), false);
  assert.equal(marVerifyCheckpoint(null as unknown as MARCheckpoint), false);
});

test('Chaîne : valide, puis rompue (parent absent, depth, session)', () => {
  const g = marCreateCheckpoint('s', 0, null, R, 'g');
  const c1 = marCreateCheckpoint('s', 1, g.hash, R, 'c1');
  const c2 = marCreateCheckpoint('s', 2, c1.hash, R, 'c2');
  const map = new Map([g, c1, c2].map((c) => [c.hash, c]));
  assert.equal(marVerifyChain(c2, (h) => map.get(h)), true);

  map.delete(c1.hash);
  assert.equal(marVerifyChain(c2, (h) => map.get(h)), false);

  const skip = marCreateCheckpoint('s', 5, g.hash, R, 'saut de profondeur');
  assert.equal(marVerifyLink(skip, g), false);
  const other = marCreateCheckpoint('autre', 1, g.hash, R, 'autre session');
  assert.equal(marVerifyLink(other, g), false);
});

test('Diff : aller-retour sur cas limites (CRLF, sans fin de ligne, unicode)', () => {
  const cases: [string, string][] = [
    ['a\nb\nc\n', 'a\nB\nc\n'],
    ['a\r\nb\r\n', 'a\r\nB\r\n'],
    ['a\nb', 'a\nb\nc'],
    ['héllo\n😀\n', 'héllo\n😀😀\n']
  ];
  for (const [o, n] of cases) {
    const { forward, reverse } = marDiff(o, n);
    assert.equal(marApplyDiff(o, forward, marHash(n)), n);
    assert.equal(marApplyDiff(n, reverse, marHash(o)), o);
  }
});

test('marApplyDiff : un patch qui "passe" sur une base altérée est rejeté si le hash attendu est fourni', () => {
  const lines = (f: (i: number) => string) => Array.from({ length: 30 }, (_, i) => f(i)).join('\n') + '\n';
  const base = lines((i) => 'l' + i);
  const altered = lines((i) => (i === 0 ? 'ALTERE' : 'l' + i));
  const target = base.replace('l15', 'L15');
  const { forward } = marDiff(base, target);
  assert.doesNotThrow(() => marApplyDiff(altered, forward)); // comportement historique : résultat faux accepté
  assert.throws(() => marApplyDiff(altered, forward, marHash(target)), /hash mismatch/);
});

test('Checkpoint non lié : empreinte identique à la formule MAR/1.1 (aucune dérive)', () => {
  const p = marHash('parent');
  const cp = marCreateCheckpoint('s', 1, p, R, 'c');
  assert.equal(cp.hash, marHash(JSON.stringify(['MAR/1.1:checkpoint', 's', 1, p, R, 'c'])));
  assert.equal('parentSessionHash' in cp, false);
});

test('Liaison inter-session : genèse seulement, empreinte distincte, falsification détectée', () => {
  const parent = marCreateCheckpoint('A', 3, marHash('pp'), R, 'tête A');
  const linked = marCreateCheckpoint('B', 0, null, R, 'genèse B', parent.hash);
  assert.equal(linked.parentSessionHash, parent.hash);
  assert.equal(marVerifyCheckpoint(linked), true);
  assert.notEqual(linked.hash, marCreateCheckpoint('B', 0, null, R, 'genèse B').hash);
  assert.equal(marVerifyCheckpoint({ ...linked, parentSessionHash: marHash('autre') }), false);
  const stripped: MARCheckpoint = { ...linked };
  delete stripped.parentSessionHash;
  assert.equal(marVerifyCheckpoint(stripped), false);
  // Une liaison n'existe qu'à la genèse, et doit être une empreinte valide
  assert.throws(() => marCreateCheckpoint('B', 1, marHash('x'), R, 'c', parent.hash));
  assert.throws(() => marCreateCheckpoint('B', 0, null, R, 'g', 'pas-un-hash'));
});

test('Chaîne inter-session : suivie jusqu’à la tête parente, rompue si elle manque ou est falsifiée', () => {
  const g = marCreateCheckpoint('A', 0, null, R, 'g');
  const a1 = marCreateCheckpoint('A', 1, g.hash, R, 'a1');
  const b0 = marCreateCheckpoint('B', 0, null, R, 'b0', a1.hash);
  const b1 = marCreateCheckpoint('B', 1, b0.hash, R, 'b1');
  const map = new Map([g, a1, b0, b1].map((c) => [c.hash, c]));
  const lookup = (h: string) => map.get(h);
  assert.equal(marVerifyChain(b1, lookup), true);

  map.delete(a1.hash);
  assert.equal(marVerifyChain(b1, lookup), false);
  map.set(a1.hash, { ...a1, summary: 'falsifié' }); // objet qui ne correspond plus à son hash
  assert.equal(marVerifyChain(b1, lookup), false);
  map.set(a1.hash, a1);

  // Une liaison vers une tête de même identifiant de session n'est pas une liaison inter-session
  const sameSession = marCreateCheckpoint('A', 0, null, R, 'x', a1.hash);
  assert.equal(marVerifyLink(sameSession, a1), false);
});

test('marVerifyChain : boucle A→B→A rejetée et terminée', () => {
  // Une boucle authentique exigerait une collision SHA-256. Ce test couvre donc la forme forgée :
  // chaque genèse pointe vers l'autre sans hash valide. La vérification doit échouer et rendre la main.
  const a = marCreateCheckpoint('A', 0, null, R, 'a');
  const b = marCreateCheckpoint('B', 0, null, R, 'b', a.hash);
  const forgedA: MARCheckpoint = { ...a, parentSessionHash: b.hash };
  const forgedB: MARCheckpoint = { ...b, parentSessionHash: forgedA.hash };
  const map = new Map<string, MARCheckpoint>([[a.hash, forgedA], [b.hash, forgedB]]);
  // Le compteur prouve la terminaison : une vérification qui bouclerait ferait croître les appels sans limite.
  let calls = 0;
  const lookup = (h: string) => { calls++; return map.get(h); };
  assert.equal(marVerifyChain(forgedB, lookup), false);
  assert.ok(calls <= 2, `appels de recherche trop nombreux : ${calls}`);
  calls = 0;
  assert.equal(marVerifyChain(b, lookup), false);
  assert.ok(calls <= 2, `appels de recherche trop nombreux : ${calls}`);
});
