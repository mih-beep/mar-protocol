/**
 * Interface de la recherche sémantique : textes FR + EN présents et sans jargon en mode débutant, ONNX affiché grisé
 * avec sa raison, et dialogue de configuration présent dans la page.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as vm from 'node:vm';
import { findJargon } from '../src/ux-vocabulary.js';

const I18N_SRC = fs.readFileSync(new URL('../app/public/i18n.js', import.meta.url), 'utf8');
const INDEX_HTML = fs.readFileSync(new URL('../app/public/index.html', import.meta.url), 'utf8');

/** Charge i18n.js comme le navigateur (script classique) et renvoie les dictionnaires. */
function loadDict(): Record<'fr' | 'en', Record<string, string>> {
  const sandbox: Record<string, unknown> = {
    module: { exports: {} },
    navigator: { language: 'fr-FR' },
    localStorage: { getItem: () => null, setItem: () => {} },
  };
  vm.runInNewContext(I18N_SRC, sandbox);
  return (sandbox.module as { exports: { DICT: Record<'fr' | 'en', Record<string, string>> } }).exports.DICT;
}
const DICT = loadDict();
const semKeys = Object.keys(DICT.fr).filter((k) => k.startsWith('rag.semantic.'));

test('Sémantique : mêmes clés en français et en anglais, aucune valeur vide', () => {
  assert.ok(semKeys.length >= 20, `clés trouvées : ${semKeys.length}`);
  for (const k of semKeys) {
    assert.ok(k in DICT.en, `absente de l’anglais : ${k}`);
    assert.ok(DICT.fr[k].trim() !== '' && DICT.en[k].trim() !== '', `vide : ${k}`);
  }
  for (const k of Object.keys(DICT.en).filter((x) => x.startsWith('rag.semantic.'))) {
    assert.ok(k in DICT.fr, `absente du français : ${k}`);
  }
});

test('Sémantique : aucun mot technique dans les textes visibles en mode débutant', () => {
  for (const k of semKeys.filter((x) => !/expert/i.test(x))) {
    assert.deepEqual(findJargon(DICT.fr[k]), [], `jargon dans ${k}`);
  }
});

test('Sémantique : « Ollama » n’est jamais traduit', () => {
  for (const lang of ['fr', 'en'] as const) {
    assert.match(DICT[lang]['rag.semantic.ollama.option'], /Ollama/);
  }
});

test('Sémantique : ONNX grisé, avec la raison « Phase 2 — voir docs/RAG.md » dans les deux langues', () => {
  assert.match(DICT.fr['rag.semantic.onnx.reason'], /Phase 2/);
  assert.match(DICT.fr['rag.semantic.onnx.reason'], /docs\/RAG\.md/);
  assert.match(DICT.en['rag.semantic.onnx.reason'], /Phase 2/);
  assert.match(DICT.en['rag.semantic.onnx.reason'], /docs\/RAG\.md/);
  assert.match(INDEX_HTML, /name="backend" value="onnx" disabled/, 'la radio ONNX ne peut pas être choisie');
});

test('Sémantique : le dialogue de configuration et son bouton d’ouverture sont dans la page', () => {
  assert.match(INDEX_HTML, /<dialog id="semantic-dlg"/);
  assert.match(INDEX_HTML, /id="open-semantic"/);
  for (const id of ['sem-url', 'sem-model', 'sem-test', 'sem-save', 'sem-index-go', 'sem-prog', 'sem-stats']) {
    assert.match(INDEX_HTML, new RegExp(`id="${id}"`), `élément absent : ${id}`);
  }
});
