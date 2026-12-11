import { test } from 'node:test';
import assert from 'node:assert/strict';
import { measureRatios, toMarkdown } from '../bench/ratios.js';

test('ratios : invariants structurels (pas de valeurs de tas exactes)', async () => {
  const r = await measureRatios({ historyTokens: 5000, selectTokens: 500, msgTokens: 50, kvBytesPerToken: 131072, prefillTokPerS: 2000 });
  // la sélection est identique avec et sans MAR : MAR n'apporte aucun gain de prefill
  assert.equal(r.prefill.identicalSelection, true);
  assert.equal(r.prefill.gainMarVsSelectionAlone, 1);
  // le gain naïf -> sélection existe et reste borné par N/k
  assert.ok(r.prefill.gainSelectionVsNaive > 5 && r.prefill.gainSelectionVsNaive <= 5000 / 450);
  assert.ok(r.prefill.selectedTokens <= 500);
  // le KV cache suit la formule fournie
  assert.equal(r.kvCache.naiveBytes, r.prefill.naiveTokens * 131072);
  // le pointeur est minuscule devant l'historique
  assert.ok(r.idleMemory.pointerHashHeapBytes >= 32 && r.idleMemory.pointerHashHeapBytes < 300);
  assert.ok(r.idleMemory.stateFileBytes > r.idleMemory.textBytes);
  // temps : positifs, et le ratio de prefill n'existe que parce qu'une vitesse a été fournie
  for (const v of [r.verification.chainVerifyMs, r.verification.verifiedFullHistoryMs, r.verification.verifiedTailReadMs, r.idleMemory.rehydrateFromDiskMs]) assert.ok(v >= 0);
  assert.notEqual(r.verification.verifiedTailOverPrefill, null);
  assert.match(toMarkdown(r), /Mesuré le/);
});

test('ratios : sans vitesse de prefill fournie, aucun ratio de temps inventé', async () => {
  const r = await measureRatios({ historyTokens: 2000, selectTokens: 300, msgTokens: 50, kvBytesPerToken: 1000 });
  assert.equal(r.verification.verifiedTailOverPrefill, null);
  assert.equal(r.verification.prefillMsOfSelection, null);
});
