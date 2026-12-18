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

test('Sémantique : le modèle local est coché par défaut, Ollama est une option avancée', () => {
  assert.match(INDEX_HTML, /name="backend" value="onnx" checked/, 'le modèle local est le choix par défaut');
  assert.doesNotMatch(INDEX_HTML, /name="backend" value="onnx" disabled/, 'la radio locale est utilisable');
  assert.doesNotMatch(INDEX_HTML, /name="backend" value="ollama" checked/);
  assert.match(DICT.fr['rag.semantic.onnx.option'], /recommandé/);
  assert.match(DICT.en['rag.semantic.onnx.option'], /recommended/);
  assert.match(DICT.fr['rag.semantic.onnx.info'], /Modèle : multilingual-e5-small · ~118 Mo · 0 réseau · 384 dim/);
  assert.match(DICT.fr['rag.semantic.ollama.option'], /avancé/);
  for (const lang of ['fr', 'en'] as const) {
    assert.doesNotMatch(Object.values(DICT[lang]).join('\n'), /Phase 2/, `plus aucune mention de la phase 2 (${lang})`);
  }
});

test('Sémantique : les états « modèle absent » et « moteur absent » disent quoi faire, dans les deux langues', () => {
  for (const k of ['rag.semantic.state.local-missing', 'rag.semantic.state.engine-missing']) {
    assert.match(DICT.fr[k], /docs\/RAG\.md/, `${k} renvoie à la documentation`);
    assert.match(DICT.en[k], /docs\/RAG\.md/);
    assert.match(DICT.fr[k], /Ollama/, `${k} propose l’option de secours`);
  }
});

test('Sémantique : le dialogue de configuration et son bouton d’ouverture sont dans la page', () => {
  assert.match(INDEX_HTML, /<dialog id="semantic-dlg"/);
  assert.match(INDEX_HTML, /id="open-semantic"/);
  assert.match(INDEX_HTML, /id="sem-ollama" hidden/, 'les champs Ollama ne s’affichent que pour Ollama');
  for (const id of ['sem-url', 'sem-model', 'sem-test', 'sem-save', 'sem-index-go', 'sem-prog', 'sem-stats']) {
    assert.match(INDEX_HTML, new RegExp(`id="${id}"`), `élément absent : ${id}`);
  }
});
