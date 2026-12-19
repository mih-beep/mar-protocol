import { test } from 'node:test';
import assert from 'node:assert/strict';
import { embedDevice } from '../src/embeddings-onnx.js';

test('moteur local : périphérique « cpu » par défaut, jamais « wasm » (refusé par le build Node de transformers)', () => {
  assert.equal(embedDevice({}), 'cpu');
  assert.notEqual(embedDevice({}), 'wasm');
});

test('moteur local : MAR_EMBED_DEVICE remplace le périphérique ; une valeur vide revient au défaut', () => {
  assert.equal(embedDevice({ MAR_EMBED_DEVICE: 'cuda' }), 'cuda');
  assert.equal(embedDevice({ MAR_EMBED_DEVICE: '' }), 'cpu');
});
