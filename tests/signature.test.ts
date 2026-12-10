import { test } from 'node:test';
import assert from 'node:assert/strict';
import { marHash, marCreateCheckpoint } from '../src/mar-core.js';
import { marGenerateSigningKeys, marSignCheckpoint, marVerifyCheckpointSignature, marKeyFingerprint } from '../src/signature.js';

const cp = marCreateCheckpoint('s', 0, null, marHash('r'), 'x');

test('Ed25519 : signature valide avec la clé de confiance', () => {
  const k = marGenerateSigningKeys();
  const sig = marSignCheckpoint(cp, k.privateKey);
  assert.equal(sig.publicKey, k.publicKey);
  assert.equal(marVerifyCheckpointSignature(cp, sig, k.publicKey), true);
  assert.equal(marKeyFingerprint(k.publicKey).length, 64);
});

test('Ed25519 : refus si autre clé, autre checkpoint, signature ou checkpoint altérés', () => {
  const k = marGenerateSigningKeys();
  const evil = marGenerateSigningKeys();
  const sig = marSignCheckpoint(cp, k.privateKey);
  assert.equal(marVerifyCheckpointSignature(cp, sig, evil.publicKey), false);
  // un attaquant qui signe avec SA clé et la met dans la signature n'est pas accepté sans la clé de confiance
  assert.equal(marVerifyCheckpointSignature(cp, marSignCheckpoint(cp, evil.privateKey), k.publicKey), false);
  const cp2 = marCreateCheckpoint('s', 0, null, marHash('r2'), 'x');
  assert.equal(marVerifyCheckpointSignature(cp2, sig, k.publicKey), false);
  const bad = { ...sig, signature: (sig.signature[0] === '0' ? '1' : '0') + sig.signature.slice(1) };
  assert.equal(marVerifyCheckpointSignature(cp, bad, k.publicKey), false);
  assert.equal(marVerifyCheckpointSignature({ ...cp, summary: 'y' }, sig, k.publicKey), false);
  assert.equal(marVerifyCheckpointSignature(cp, { ...sig, signature: 'zz' }, k.publicKey), false);
  assert.equal(marVerifyCheckpointSignature(cp, null as never, k.publicKey), false);
  assert.throws(() => marSignCheckpoint({ ...cp, summary: 'y' }, k.privateKey));
  assert.throws(() => marSignCheckpoint(cp, 'pas-hex'));
});
