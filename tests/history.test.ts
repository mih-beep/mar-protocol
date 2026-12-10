import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildStore } from './helpers/fixtures.js';
import {
  marStateAt, marDiffCheckpoints, marProveMessageAt, marBuildProofBundle, marVerifyProofBundle,
  marVerifyMessageProof, marGenerateSigningKeys, marSignCheckpoint, MARHistoryError, MARAgent, MARContentStore
} from '../src/index.js';

test('état à l\'étape N : exact, par depth et par hash', () => {
  const { store, texts } = buildStore(60);
  const s = marStateAt(store, 'tab', { depth: 46 });
  assert.equal(s.checkpoint.depth, 46);
  assert.deepEqual(s.messages, texts.slice(0, 47));
  assert.equal(s.chainLength, 47);
  assert.deepEqual(marStateAt(store, 'tab', { hash: s.checkpoint.hash }).messages, s.messages);
  assert.throws(() => marStateAt(store, 'tab', { depth: 99 }), MARHistoryError);
  assert.throws(() => marStateAt(store, 'inconnu', { depth: 0 }), MARHistoryError);
});

test('diff entre checkpoints : messages ajoutés, sens imposé', () => {
  const { store, texts } = buildStore(10);
  assert.deepEqual(marDiffCheckpoints(store, 'tab', { depth: 3 }, { depth: 6 }).added, texts.slice(4, 7));
  assert.deepEqual(marDiffCheckpoints(store, 'tab', { depth: 3 }, { depth: 3 }).added, []);
  assert.throws(() => marDiffCheckpoints(store, 'tab', { depth: 6 }, { depth: 3 }), MARHistoryError);
});

test('preuve de message à une étape', () => {
  const store = new MARContentStore();
  const agent = new MARAgent({ onSeal: store.onSeal });
  for (const m of ['a', 'b', 'c']) agent.addMessage('t', m);
  agent.createMemoryCheckpoint('t', 'lot');
  const r = marProveMessageAt(store, 't', { depth: 0 }, 1);
  assert.equal(r.message, 'b');
  assert.equal(marVerifyMessageProof(r.message, r.proof, r.checkpoint), true);
  assert.throws(() => marProveMessageAt(store, 't', { depth: 0 }, 3), MARHistoryError);
});

test('sessions liées : l\'état traverse la liaison inter-session', () => {
  const store = new MARContentStore();
  const agent = new MARAgent({ onSeal: store.onSeal });
  agent.addMessage('p', 'p0'); const p = agent.createMemoryCheckpoint('p', 'parent');
  agent.linkSession('c', p.hash);
  agent.addMessage('c', 'c0'); agent.createMemoryCheckpoint('c', 'enfant');
  assert.deepEqual(marStateAt(store, 'c', { depth: 0 }).messages, ['p0', 'c0']);
});

test('dossier de preuve : valide, signature, et toute altération détectée', () => {
  const { store } = buildStore(8);
  const k = marGenerateSigningKeys();
  const head = store.headOf('tab')!;
  const bundle = marBuildProofBundle(store, 'tab', { signature: marSignCheckpoint(head, k.privateKey) });
  assert.equal(bundle.chain.length, 8);
  assert.equal(JSON.stringify(bundle).includes('m3'), false, 'le dossier ne contient pas le contenu des messages');
  const copy = () => JSON.parse(JSON.stringify(bundle)) as typeof bundle;

  const ok = marVerifyProofBundle(bundle, { trustedPublicKey: k.publicKey });
  assert.equal(ok.valid, true); assert.equal(ok.signature, 'valid');
  const noKey = marVerifyProofBundle(bundle);
  assert.equal(noKey.valid, false); assert.equal(noKey.signature, 'untrusted'); assert.equal(noKey.chainValid, true);
  assert.equal(marVerifyProofBundle(bundle, { trustedPublicKey: marGenerateSigningKeys().publicKey }).signature, 'invalid');

  const t1 = copy(); t1.chain[3].summary = 'altéré';
  assert.equal(marVerifyProofBundle(t1, { trustedPublicKey: k.publicKey }).chainValid, false);
  const t2 = copy(); t2.chain.splice(3, 1);
  assert.equal(marVerifyProofBundle(t2, { trustedPublicKey: k.publicKey }).valid, false);
  const t3 = copy(); t3.chain.reverse();
  assert.equal(marVerifyProofBundle(t3, { trustedPublicKey: k.publicKey }).valid, false);
  const t4 = copy(); t4.tabId = 'autre';
  assert.equal(marVerifyProofBundle(t4, { trustedPublicKey: k.publicKey }).bundleHashValid, false);
  const t5 = copy(); t5.chain.pop(); // on retire la genèse : la nouvelle dernière entrée a un parent
  assert.equal(marVerifyProofBundle(t5, { trustedPublicKey: k.publicKey }).valid, false);
  assert.equal(marVerifyProofBundle(null as never).valid, false);
  assert.equal(marVerifyProofBundle({ ...copy(), format: 'x' } as never).valid, false);
});

test('dossier de preuve : signature invérifiable, option explicite, signature exigée, retrait de la signature', () => {
  const { store } = buildStore(4);
  const k = marGenerateSigningKeys();
  const evil = marGenerateSigningKeys();
  const signed = marBuildProofBundle(store, 'tab', { signature: marSignCheckpoint(store.headOf('tab')!, k.privateKey) });
  const unsigned = marBuildProofBundle(store, 'tab');

  // défaut strict : signature présente sans clé de confiance => invalide, non authentifié
  const strict = marVerifyProofBundle(signed);
  assert.equal(strict.valid, false); assert.equal(strict.authenticated, false); assert.equal(strict.signature, 'untrusted');

  // assouplissement explicite : intègre, mais JAMAIS authentifié
  const loose = marVerifyProofBundle(signed, { allowUntrustedSignature: true });
  assert.equal(loose.valid, true); assert.equal(loose.authenticated, false); assert.equal(loose.signature, 'untrusted');

  // l'assouplissement ne couvre pas une signature fausse ni un dossier altéré
  assert.equal(marVerifyProofBundle(signed, { trustedPublicKey: evil.publicKey, allowUntrustedSignature: true }).valid, false);
  const forgedByAttacker = marBuildProofBundle(store, 'tab', { signature: marSignCheckpoint(store.headOf('tab')!, evil.privateKey) });
  assert.equal(marVerifyProofBundle(forgedByAttacker, { trustedPublicKey: k.publicKey, allowUntrustedSignature: true }).valid, false);
  const tampered = JSON.parse(JSON.stringify(signed)); tampered.chain[1].summary = 'x';
  assert.equal(marVerifyProofBundle(tampered, { allowUntrustedSignature: true }).valid, false);

  // clé de confiance fournie : authentifié
  const ok = marVerifyProofBundle(signed, { trustedPublicKey: k.publicKey });
  assert.equal(ok.valid, true); assert.equal(ok.authenticated, true);

  // sans exigence, un dossier non signé reste valide mais jamais authentifié
  const u = marVerifyProofBundle(unsigned);
  assert.equal(u.valid, true); assert.equal(u.authenticated, false); assert.equal(u.signature, 'absent');

  // requireSignature ferme le retrait de la signature
  assert.equal(marVerifyProofBundle(unsigned, { trustedPublicKey: k.publicKey, requireSignature: true }).valid, false);
  assert.equal(marVerifyProofBundle(signed, { trustedPublicKey: k.publicKey, requireSignature: true }).valid, true);
  // requireSignature prime sur allowUntrustedSignature, y compris sans clé de confiance
  const both = marVerifyProofBundle(signed, { requireSignature: true, allowUntrustedSignature: true });
  assert.equal(both.valid, false); assert.ok(both.reasons.some((r) => r.includes('exigée')));
});
