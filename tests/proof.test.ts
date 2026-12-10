import { test } from 'node:test';
import assert from 'node:assert/strict';
import { marHash, marMerkleRoot, marCreateCheckpoint } from '../src/mar-core.js';
import { marMerkleProof, marVerifyMerkleProof, marProveMessage, marVerifyMessageProof } from '../src/proof.js';

const leaves = (n: number) => Array.from({ length: n }, (_, i) => marHash('m' + i));

test('preuve Merkle : valide pour toute taille 1..40 et tout indice, racine = marMerkleRoot', () => {
  for (let n = 1; n <= 40; n++) {
    const l = leaves(n);
    const root = marMerkleRoot(l);
    for (let i = 0; i < n; i++) {
      const p = marMerkleProof(l, i);
      assert.equal(p.root, root, `n=${n} i=${i}`);
      assert.equal(marVerifyMerkleProof(p, root), true, `n=${n} i=${i}`);
    }
  }
});

test('preuve Merkle : toute altération est refusée', () => {
  const l = leaves(13);
  const root = marMerkleRoot(l);
  const p = marMerkleProof(l, 6);
  assert.equal(marVerifyMerkleProof({ ...p, leafHash: marHash('autre') }, root), false);
  assert.equal(marVerifyMerkleProof({ ...p, root: marHash('x') }), false);
  assert.equal(marVerifyMerkleProof(p, marHash('autre racine')), false);
  const flipped = p.steps.map((s, i) => (i === 0 ? { ...s, side: s.side === 'left' ? 'right' : 'left' } : s)) as typeof p.steps;
  assert.equal(marVerifyMerkleProof({ ...p, steps: flipped }, root), false);
  assert.equal(marVerifyMerkleProof({ ...p, steps: p.steps.slice(1) }, root), false);
  assert.equal(marVerifyMerkleProof({ ...p, steps: [...p.steps, ...p.steps] }, root), false);
  assert.equal(marVerifyMerkleProof(null as never), false);
  assert.equal(marVerifyMerkleProof({ leafHash: 'x', steps: [], root: 'y' }), false);
  assert.throws(() => marMerkleProof(l, 13), RangeError);
  assert.throws(() => marMerkleProof(l, -1), RangeError);
});

test('preuve de message : liée à la racine et à la validité du checkpoint', () => {
  const msgs = ['a', 'b', 'c', 'd', 'e'];
  const cp = marCreateCheckpoint('s', 0, null, marMerkleRoot(msgs.map((m) => marHash(m))), 'x');
  const p = marProveMessage(msgs, 3);
  assert.equal(marVerifyMessageProof('d', p, cp), true);
  assert.equal(marVerifyMessageProof('D', p, cp), false);
  assert.equal(marVerifyMessageProof('d', p, { ...cp, summary: 'altéré' }), false);
  const other = marCreateCheckpoint('s', 0, null, marMerkleRoot(['z'].map((m) => marHash(m))), 'x');
  assert.equal(marVerifyMessageProof('d', p, other), false);
  assert.equal(marVerifyMessageProof('\uD800', p, cp), false); // surrogate isolé : refus, pas d'exception
});
