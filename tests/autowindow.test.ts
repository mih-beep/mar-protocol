import { test } from 'node:test';
import assert from 'node:assert/strict';
import { marSuggestWindow, MAR_AUTO_LEVELS } from '../src/autowindow.js';
import { MAROllama } from '../src/adapters/mar-ollama.js';

test('niveaux : question simple → 2000, standard → 4000, moyenne → 8000, complexe → 16000, experte → 32000', () => {
  assert.equal(marSuggestWindow({ text: 'Quelle heure est-il ?' }).windowSize, 2000);
  assert.equal(marSuggestWindow({ text: 'Peux-tu me recommander un bon livre de science-fiction que tu aurais aimé lire cette année, avec un court résumé de ce qui le distingue des autres ? '.repeat(2), documents: 0 }).level, 'standard');
  assert.equal(marSuggestWindow({ text: 'Compare ces deux approches.' }).windowSize, 8000);
  assert.equal(marSuggestWindow({ text: 'Analyse et compare ces contrats.\n' + '1. a\n2. b\n3. c\n4. d\n5. e', documents: 3 }).windowSize, 16000);
  const e = marSuggestWindow({ text: 'Fais un audit exhaustif de ce code :\n```js\nx\n```\n' + 'détail '.repeat(300), documents: 8, history: 300 });
  assert.equal(e.level, 'expert'); assert.equal(e.windowSize, MAR_AUTO_LEVELS.expert);
  assert.ok(e.reasons.length >= 3);
});

test('déterministe, tolère une entrée invalide, les valeurs restent dans les bornes de windowSize', () => {
  const a = marSuggestWindow({ text: 'Résume ce document.', documents: 2 });
  assert.deepEqual(a, marSuggestWindow({ text: 'Résume ce document.', documents: 2 }));
  assert.equal(marSuggestWindow({ text: undefined as unknown as string }).level, 'simple');
  for (const w of Object.values(MAR_AUTO_LEVELS)) assert.ok(w >= 256 && w <= 10_000_000);
});

test('MAROllama : en mode auto la fenêtre suit la tâche ; un windowSize explicite l\'emporte', async () => {
  const fetchOk = (async () => new Response(JSON.stringify({ message: { content: 'ok' } }), { status: 200 })) as unknown as typeof fetch;
  const a = new MAROllama({ model: 'm', autoWindow: true, fetch: fetchOk });
  await a.chat('s', 'Bonjour'); assert.equal(a.lastWindow, 2000);
  await a.chat('s', 'Analyse et compare en détail ces deux architectures, étape par étape.'); assert.ok(a.lastWindow >= 8000);
  const b = new MAROllama({ model: 'm', autoWindow: true, windowSize: 5000, fetch: fetchOk, onWarning: () => {} });
  await b.chat('s', 'Analyse et compare en détail ces deux architectures.'); assert.equal(b.lastWindow, 5000);
});
