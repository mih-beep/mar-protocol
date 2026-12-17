import { test } from 'node:test';
import assert from 'node:assert/strict';
import { humanError, classifyError, type HumanErrorKind } from '../src/human-error.js';
import { findJargon, JARGON } from '../src/ux-vocabulary.js';

const sys = (code: string, message: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(message), { code }, extra);

test('port occupé : le message exigé, avec le numéro du port', () => {
  const e = sys('EADDRINUSE', 'listen EADDRINUSE: address already in use 127.0.0.1:8080');
  assert.equal(humanError(e, { port: 8080 }).message, 'Le port 8080 est déjà utilisé. Voulez-vous que MAR en choisisse un autre ?');
  assert.equal(humanError(e).kind, 'port-busy');
});

test('aucune erreur système brute n\'est affichée : code, chemin et texte d\'origine disparaissent', () => {
  const e = sys('EACCES', "EACCES: permission denied, open '/srv/mem/sessions.json'");
  const h = humanError(e, { dir: '/srv/mem' });
  assert.equal(h.kind, 'no-write-access');
  assert.match(h.message, /ne peut pas écrire dans le dossier de mémoire \(\/srv\/mem\)/);
  assert.doesNotMatch(h.message, /EACCES|permission denied|sessions\.json/);
  assert.equal(humanError(sys('ENOSPC', 'ENOSPC: no space left')).kind, 'disk-full');
});

test('erreur inconnue : message générique, sans le texte ni la pile', () => {
  const h = humanError(new Error('boom at /home/x/y.ts:12:3'));
  assert.equal(h.kind, 'unknown');
  assert.doesNotMatch(h.message, /boom|y\.ts|at \//);
});

test('moteur injoignable (fetch échoué, connexion refusée) et erreur de moteur distinctes', () => {
  const injoignable = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  assert.equal(classifyError(injoignable), 'engine-unreachable');
  assert.equal(classifyError(new Error('[MAR-Ollama] HTTP 404 : modèle introuvable')), 'engine-error');
});

test('fichier altéré : message humain, sans trace', () => {
  const h = humanError(sys('MAR_CORRUPT', 'Structure invalide\n    at parse (x.js:1:1)'));
  assert.equal(h.kind, 'file-altered');
  assert.match(h.message, /modifié ou endommagé/);
  assert.doesNotMatch(h.message, /\bat\b|x\.js/);
});

test('chaque message du mode débutant est exempt de vocabulaire technique (sauf la formulation exigée)', () => {
  const kinds: HumanErrorKind[] = ['port-busy', 'no-write-access', 'disk-full', 'file-altered', 'file-version', 'key-missing', 'key-wrong', 'engine-unreachable', 'engine-error', 'unknown'];
  for (const k of kinds) {
    const { message } = humanError(k, { port: 8080, dir: '/tmp/m' });
    assert.deepEqual(findJargon(message), [], `${k} : ${message}`);
  }
});

test('vocabulaire : détection insensible à la casse, exemptions limitées à « Le port »', () => {
  assert.deepEqual(findJargon('Le port 8080 est déjà utilisé.'), []);
  assert.deepEqual(findJargon('Port 8080 occupé'), ['Port']);
  assert.deepEqual(findJargon("Empreinte d'entrée : hash"), ['hash']);
  assert.deepEqual(findJargon('Ed25519 et ed25519'), ['Ed25519', 'ed25519']);
  assert.deepEqual(findJargon('un KV cache ici'), ['KV cache']);
  assert.deepEqual(findJargon('cache KV et SHA-256'), ['SHA-256'], 'l\'ordre « cache KV » n\'est pas la locution interdite');
  assert.deepEqual(findJargon('Empreinte, sauvegarde, mots, mémoire active'), []);
  assert.deepEqual(findJargon('Cidre et ports de mer'), ['ports'], 'Cidre ne déclenche rien ; « ports » est un mot interdit');
  for (const w of JARGON) assert.ok(findJargon(`le mot ${w} seul`).length >= 1, w);
});
