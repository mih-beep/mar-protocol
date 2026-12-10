import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runBench, countingModel, selectBounded } from '../bench/bench.js';

test('bench : exécutable, prefill identique, restauration exacte, reprise < redémarrage', async () => {
  const r = await runBench({ steps: 20, budget: 600, interval: 1, seed: 7, model: countingModel });
  assert.equal(r.prefill.identical, true);
  assert.equal(r.marOverhead.restoreExact, true);
  assert.ok(r.failureModel.lostWorkFractionWithMar < r.failureModel.lostWorkFractionWithoutMar);
  assert.equal(r.failureModel.lostWorkFractionWithMar, 0);
});

test('sélection bornée : respecte le budget, garde toujours le dernier message', () => {
  const h = ['a'.repeat(400), 'b'.repeat(400), 'c'.repeat(400)];
  assert.deepEqual(selectBounded(h, 150), [h[2]]);
  assert.deepEqual(selectBounded(h, 1000), h);
});
