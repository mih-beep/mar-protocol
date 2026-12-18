/**
 * Tests de l'internationalisation de l'interface (FR + EN, rien d'autre).
 *  - dictionnaire : mêmes clés en français et en anglais, mêmes paramètres {…} dans les deux langues ;
 *  - détection : « fr… » → français, sinon anglais ; choix mémorisé prioritaire ;
 *  - page : chaque texte visible passe par data-i18n (donc se traduit) ; chaque clé citée existe dans les deux langues ;
 *  - API : chaque code renvoyé par le serveur a une traduction dans les deux langues ;
 *  - le fichier i18n.js est servi comme les autres scripts (même politique de sécurité).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vm from 'node:vm';
import * as fsp from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { createApp } from '../app/server.js';
import { removeTree } from '../src/portable.js';
import { findJargon } from '../src/ux-vocabulary.js';

const read = (rel: string) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
const I18N_SRC = read('../app/public/i18n.js');
const HTML = read('../app/public/index.html');
const APP_JS = read('../app/public/app.js');

/** Charge i18n.js comme le ferait le navigateur (script classique, sans module). */
function loadI18n(nav: string, store: Record<string, string> = {}) {
  const sandbox: Record<string, unknown> = {
    module: { exports: {} },
    navigator: { language: nav },
    localStorage: { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = v; } },
  };
  vm.runInNewContext(I18N_SRC, sandbox);
  return (sandbox.module as { exports: Api }).exports;
}
type Api = {
  DICT: Record<'fr' | 'en', Record<string, string>>;
  detect: (nav: string) => 'fr' | 'en';
  lang: () => 'fr' | 'en';
  setLang: (l: string) => boolean;
  t: (key: string, params?: Record<string, unknown>) => string;
  plural: (n: number, word: string) => string;
  messageOf: (data: unknown, fallback: string) => string;
  applyStatic: (doc: unknown) => string;
};

const i18n = loadI18n('fr-FR');
const { fr, en } = { fr: i18n.DICT.fr, en: i18n.DICT.en };

function placeholders(s: string): string[] {
  return [...new Set([...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))].sort();
}

test('dictionnaire : mêmes clés en français et en anglais, aucune valeur vide', () => {
  assert.deepEqual(Object.keys(en).sort(), Object.keys(fr).sort());
  for (const [k, v] of Object.entries(fr)) assert.ok(v.trim().length > 0, `fr vide : ${k}`);
  for (const [k, v] of Object.entries(en)) assert.ok(v.trim().length > 0, `en vide : ${k}`);
});

test('dictionnaire : les paramètres {…} sont les mêmes dans les deux langues', () => {
  for (const k of Object.keys(fr)) assert.deepEqual(placeholders(en[k]), placeholders(fr[k]), `paramètres différents : ${k}`);
});

test('dictionnaire : les mots comptés ont leur forme singulier et pluriel dans les deux langues', () => {
  for (const w of ['check', 'conv', 'msg', 'turn', 'media', 'unmeasured', 'kept', 'added', 'missing', 'imported', 'image']) {
    assert.ok(fr[`${w}.one`] && fr[`${w}.many`], `fr ${w}`);
    assert.ok(en[`${w}.one`] && en[`${w}.many`], `en ${w}`);
  }
});

test('mode débutant : les textes français du dictionnaire ne contiennent pas de vocabulaire technique', () => {
  // Textes réservés au mode expert (ou mot courant de l'erreur de port, déjà présent avant l'internationalisation).
  const EXPERT = new Set(['chat.expertMeta', 'memory.checkpointLine', 'px.upstream', 'px.keyRead', 'models.expectedLabel', 'models.expectedPlaceholder', 'stats.detail', 'memory.expertText', 'err.port-busy']);
  for (const [k, v] of Object.entries(fr)) {
    if (EXPERT.has(k) || /expert/i.test(k) || /^rag\.\w+\.expert$/.test(k)) continue;
    assert.deepEqual(findJargon(v), [], `« ${k} » : ${v}`);
  }
});

test('anglais : aucun mot français courant dans les textes anglais (sauf le nom de la langue)', () => {
  const FRENCH = /\b(le|la|les|est|vous|dans|pour|une|des|sans|avec|votre|vos|pas|mots?)\b/i;
  for (const [k, v] of Object.entries(en)) {
    if (k === 'settings.fr') continue; // « Français » : le nom de la langue, écrit dans sa langue
    assert.doesNotMatch(v, FRENCH, `« ${k} » : ${v}`);
  }
});

test('détection : « fr… » → français ; toute autre langue → anglais', () => {
  assert.equal(i18n.detect('fr-FR'), 'fr');
  assert.equal(i18n.detect('fr-CA'), 'fr');
  assert.equal(i18n.detect('FR'), 'fr');
  assert.equal(i18n.detect('en-US'), 'en');
  assert.equal(i18n.detect('de-DE'), 'en');
  assert.equal(i18n.detect(''), 'en');
});

test('langue : le choix mémorisé l’emporte sur le navigateur ; une langue inconnue est refusée', () => {
  const store: Record<string, string> = { 'mar-lang': 'en' };
  const api = loadI18n('fr-FR', store);
  assert.equal(api.lang(), 'en', 'choix mémorisé prioritaire');
  assert.equal(api.setLang('de'), false, 'langue inconnue refusée');
  assert.equal(api.lang(), 'en', 'rien n’a changé');
  assert.equal(api.setLang('fr'), true);
  assert.equal(store['mar-lang'], 'fr', 'choix écrit');
  const sans = loadI18n('en-GB', {});
  assert.equal(sans.lang(), 'en', 'sans choix : navigateur anglais → anglais');
});

test('t() : paramètres remplacés, clé inconnue rendue telle quelle, repli sur le français', () => {
  const store: Record<string, string> = { 'mar-lang': 'en' };
  const api = loadI18n('fr-FR', store);
  assert.equal(api.t('stats.compare', { without: '1 000', withMem: '200', pct: 80 }), 'Without memory: ≈ 1 000 words · with memory: ≈ 200 words · saved: 80%');
  assert.equal(api.t('cle.inconnue'), 'cle.inconnue');
  assert.equal(api.t('stats.compare', { without: '1' }).includes('{withMem}'), true, 'paramètre absent laissé visible, pas inventé');
});

test('pluriel : chaque langue accorde son propre nombre', () => {
  const fr1 = loadI18n('fr-FR', {});
  assert.equal(fr1.plural(1, 'check'), '1 vérification réussie');
  assert.equal(fr1.plural(3, 'check'), '3 vérifications réussies');
  const store: Record<string, string> = { 'mar-lang': 'en' };
  const en1 = loadI18n('fr-FR', store);
  assert.equal(en1.plural(1, 'conv'), '1 conversation');
  assert.equal(en1.plural(2, 'conv'), '2 conversations');
  assert.equal(en1.plural(0, 'check'), '0 successful checks', 'anglais : 0 prend le pluriel');
  assert.equal(fr1.plural(0, 'check'), '0 vérification réussie', 'français : 0 reste au singulier');
  assert.throws(() => en1.plural(2, 'inconnu'), /mot compté inconnu/);
});

test('messageOf : kind, puis code, puis texte d’origine ; paramètres absents vides', () => {
  const store: Record<string, string> = { 'mar-lang': 'en' };
  const api = loadI18n('fr-FR', store);
  assert.equal(api.messageOf({ kind: 'port-busy', params: { port: 8080 } }, 'x'), 'Port 8080 is already in use. Do you want MAR to choose another one?');
  assert.equal(api.messageOf({ kind: 'no-write-access' }, 'x'), 'MAR cannot write to the memory folder. Check the permissions of this folder.');
  assert.equal(api.messageOf({ code: 'host-refused', error: 'hôte refusé' }, 'x'), 'Address refused: MAR only accepts connections from this computer.');
  assert.equal(api.messageOf({ code: 'code-inconnu', error: 'texte d’origine' }, 'x'), 'texte d’origine');
  assert.equal(api.messageOf({}, 'repli'), 'repli');
});

test('page : chaque texte visible est sous un élément data-i18n (donc il se traduit)', () => {
  const body = HTML.slice(HTML.indexOf('<body'), HTML.indexOf('<script'));
  const stack: { tag: string; i18n: boolean }[] = [];
  const VOID = new Set(['input', 'br', 'img', 'hr', 'meta', 'link']);
  const tokens = body.matchAll(/<\/?([a-zA-Z][\w-]*)([^>]*)>|([^<]+)/g);
  const loose: string[] = [];
  for (const m of tokens) {
    if (m[3] !== undefined) {
      const text = m[3].trim();
      const covered = stack.some((e) => e.i18n);
      if (text && /[A-Za-zÀ-ÿ]/.test(text) && text !== 'MAR' && !covered) loose.push(text.slice(0, 60));
      continue;
    }
    const tag = m[1].toLowerCase(); const attrs = m[2] ?? '';
    if (m[0].startsWith('</')) {
      const idx = stack.map((e) => e.tag).lastIndexOf(tag);
      if (idx >= 0) stack.splice(idx);
      continue;
    }
    if (VOID.has(tag) || /\/\s*$/.test(attrs)) continue;
    stack.push({ tag, i18n: /\sdata-i18n="/.test(attrs) });
  }
  assert.deepEqual(loose, [], 'textes sans data-i18n');
});

test('page : chaque clé citée (data-i18n, data-i18n-title, data-i18n-placeholder) existe dans les deux langues', () => {
  const keys = new Set<string>();
  for (const m of HTML.matchAll(/data-i18n(?:-title|-placeholder)?="([^"]+)"/g)) keys.add(m[1]);
  assert.ok(keys.size > 80, `la page est traduite (${keys.size} clés)`);
  for (const k of keys) {
    assert.ok(k in fr, `absente du français : ${k}`);
    assert.ok(k in en, `absente de l’anglais : ${k}`);
  }
});

test('script : chaque clé littérale de app.js existe dans les deux langues', () => {
  const keys = new Set<string>();
  for (const m of APP_JS.matchAll(/'([a-z][\w-]*\.[a-zA-Z][\w.-]*)'/g)) keys.add(m[1]);
  assert.ok(keys.size > 40, 'clés trouvées');
  for (const k of keys) {
    assert.ok(k in fr, `absente du français : ${k}`);
    assert.ok(k in en, `absente de l’anglais : ${k}`);
  }
});

test('serveur : chaque code renvoyé à l’interface a une traduction dans les deux langues', () => {
  const codes = new Set<string>();
  for (const file of ['../app/server.ts', '../app/settings.ts']) {
    for (const m of read(file).matchAll(/code: '([\w-]+)'/g)) codes.add(m[1]);
    for (const m of read(file).matchAll(/SettingsError\([^\n]*?, '([\w-]+)'/g)) codes.add(m[1]);
  }
  for (const m of read('../app/models.ts').matchAll(/ModelError\(\d+, [^\n]*?, '([a-z]+(?:-[a-z]+)+)'/g)) codes.add(m[1]);
  assert.ok(codes.size >= 20, `codes trouvés : ${codes.size}`);
  for (const c of codes) {
    assert.ok(`api.${c}` in fr, `code sans traduction française : ${c}`);
    assert.ok(`api.${c}` in en, `code sans traduction anglaise : ${c}`);
  }
});

test('serveur : erreurs humaines (kind) traduites dans les deux langues', () => {
  const kinds = [...read('../src/human-error.ts').matchAll(/^\s+\| '([\w-]+)'/gm)].map((m) => m[1]);
  assert.ok(kinds.length >= 10);
  for (const k of kinds) {
    assert.ok(`err.${k}` in fr, `kind sans traduction française : ${k}`);
    assert.ok(`err.${k}` in en, `kind sans traduction anglaise : ${k}`);
  }
});

test('GET /i18n.js : servi avec la politique de la page (script de self, pas d’inline)', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mar-i18n-'));
  const app = await createApp({ dataDir: dir, ollamaUrl: 'http://127.0.0.1:9', windowSize: 4000, maxModelBytes: 1 << 20 });
  const url = await new Promise<string>((r) => app.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(app.address() as AddressInfo).port}`)));
  try {
    const res = await fetch(`${url}/i18n.js`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /javascript/);
    assert.match(res.headers.get('content-security-policy') ?? '', /script-src 'self'/);
    assert.equal(await res.text(), I18N_SRC);
    const page = await (await fetch(`${url}/`)).text();
    assert.match(page, /<script src="\/i18n\.js"><\/script>\s*<script src="\/app\.js"><\/script>/, 'i18n chargé avant app.js');
  } finally { app.closeAllConnections(); app.close(); await removeTree(dir); }
});
