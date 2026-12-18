/**
 * Tests de conformité du mode débutant (F.4).
 *  - Page : tout ce qui est visible en débutant (hors blocs data-expert) est exempt de vocabulaire technique.
 *  - Script : heuristique sur les chaînes littérales de app.js ; une ligne qui contient un mot technique doit être une ligne expert.
 *  - API : aucune valeur de texte renvoyée en débutant ne contient de vocabulaire technique (les clés JSON ne s'affichent pas).
 *  - Messages : import altéré, état vide, import valide, EADDRINUSE (déjà dans app-ux).
 * Limite : le contraste et la taille minimale de 14 px ne sont pas testables ici ; ils restent à vérifier à l'œil.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApp } from '../app/server.js';
import { removeTree } from '../src/portable.js';
import { findJargon } from '../src/ux-vocabulary.js';

const HTML = fs.readFileSync(new URL('../app/public/index.html', import.meta.url), 'utf8');
const JS = fs.readFileSync(new URL('../app/public/app.js', import.meta.url), 'utf8');
const I18N = fs.readFileSync(new URL('../app/public/i18n.js', import.meta.url), 'utf8');
const VOID = new Set(['input', 'br', 'img', 'hr', 'meta', 'link']);

/** Retire chaque élément marqué data-expert, avec son contenu (balise appariée). */
function stripExpert(html: string): string {
  let out = html;
  const open = /<([a-zA-Z][\w-]*)\b[^>]*\bdata-expert\b[^>]*>/;
  let m: RegExpExecArray | null;
  while ((m = open.exec(out))) {
    const tag = m[1].toLowerCase(); const start = m.index;
    if (VOID.has(tag)) { out = out.slice(0, start) + out.slice(start + m[0].length); continue; }
    const tokens = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'gi');
    tokens.lastIndex = start;
    let depth = 0; let end = -1; let t: RegExpExecArray | null;
    while ((t = tokens.exec(out))) {
      if (t[1] === '/') { depth--; if (depth === 0) { end = t.index + t[0].length; break; } } else depth++;
    }
    assert.ok(end > 0, `balise non fermée : <${tag}>`);
    out = out.slice(0, start) + out.slice(end);
  }
  return out;
}

/** Texte visible d'une page : sans styles ni scripts, avec les attributs lisibles (titre, aide de saisie, étiquette). */
function visibleText(html: string): string {
  const noBlocks = html.replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<script[\s\S]*?<\/script>/gi, ' ');
  const attrs = [...noBlocks.matchAll(/\b(?:title|placeholder|aria-label|alt)="([^"]*)"/gi)].map((x) => x[1]);
  return noBlocks.replace(/<[^>]+>/g, ' ') + ' ' + attrs.join(' ');
}

test('page débutant : aucun mot technique hors des blocs data-expert', () => {
  const text = visibleText(stripExpert(HTML));
  assert.deepEqual(findJargon(text), [], 'mots techniques visibles en débutant');
});

test('page : les blocs expert existent et sont bien balisés ; la règle CSS les masque en débutant', () => {
  assert.ok((HTML.match(/data-expert/g) ?? []).length >= 6, 'les éléments expert sont marqués');
  assert.match(HTML, /body\[data-mode="debutant"\] \[data-expert\]\s*\{[^}]*display:\s*none/);
  assert.match(HTML, /<body data-mode="debutant">/, 'débutant par défaut');
});

test('page : Accueil, Conversation, Mémoire, Passerelle et Aide sont atteignables en un clic', () => {
  for (const t of ['home', 'chat', 'memory', 'proxy', 'help']) assert.match(HTML, new RegExp(`data-tab="${t}"`), t);
  assert.match(HTML, /id="home-help"/, 'lien « Comprendre la passerelle » sur l\'accueil');
});

test('panneau Aide : trois mini-schémas ASCII, les trois coches, lien vers le README, aucun mot technique', () => {
  const help = HTML.slice(HTML.indexOf('id="tab-help"'), HTML.indexOf('id="tab-memory"'));
  assert.equal((help.match(/class="schema"/g) ?? []).length, 3);
  for (const coche of ['intact', 'utile', 'à vous']) assert.match(help, new RegExp(coche));
  assert.match(help, /README/);
  assert.deepEqual(findJargon(visibleText(help)), []);
  assert.doesNotMatch(help, /[┌┐└┘│─▶╭╮╰╯]/u, 'schémas en ASCII seulement');
});

test('onboarding : trois écrans, mémorisés dans le navigateur', () => {
  const block = /const ONB = \[([\s\S]*?)\];/.exec(JS);
  assert.ok(block, 'tableau ONB présent');
  assert.equal((block![1].match(/\['/g) ?? []).length, 3);
  assert.match(JS, /localStorage\.setItem\('mar-onboarded', '1'\)/);
});

test('mémoire : état vide « Aucune archive » ; import valide « Vérifiée » (textes présents, en français, dans le dictionnaire)', () => {
  assert.match(HTML, /Aucune archive/);
  assert.match(I18N, /'mem\.pillNone': '○ Aucune archive'/);
  assert.match(I18N, /'memory\.importOk': '✓ Vérifiée · /);
});

test('script : une chaîne au texte technique n\'apparaît que sur une ligne expert', () => {
  const lignes = JS.split('\n');
  const literal = /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g;
  for (const line of lignes) {
    if (line.trim().startsWith('//') || /expert/i.test(line)) continue;
    for (const lit of line.match(literal) ?? []) {
      assert.deepEqual(findJargon(lit), [], `« ${lit} » dans : ${line.trim()}`);
    }
  }
});

function stringValues(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => stringValues(x, out));
  else if (v && typeof v === 'object') Object.values(v).forEach((x) => stringValues(x, out));
  return out;
}

test('API en débutant : aucune valeur de texte ne contient de vocabulaire technique', async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mar-conf-'));
  const app = await createApp({ dataDir: dir, ollamaUrl: 'http://127.0.0.1:9', windowSize: 4000, maxModelBytes: 1 << 20 });
  const url = await new Promise<string>((r) => app.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(app.address() as AddressInfo).port}`)));
  try {
    const H = { 'x-mar-app': '1' };
    const pages = ['/api/status', '/api/settings', '/api/proxy', '/api/stats?range=all', '/api/stats/tours?range=all', '/api/sessions', '/api/models', '/api/stats?range=jamais', '/api/window-check?size=50'];
    for (const p of pages) {
      const r = await fetch(url + p);
      const data = await r.json();
      for (const s of stringValues(data)) assert.deepEqual(findJargon(s), [], `${p} : « ${s} »`);
    }
    const refus = await fetch(`${url}/api/settings`, { method: 'PUT', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify({ rag: 'intelligent' }) });
    for (const s of stringValues(await refus.json())) assert.deepEqual(findJargon(s), [], `refus de réglage : « ${s} »`);
    const inconnu = await fetch(`${url}/api/settings`, { method: 'PUT', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'x' }) });
    for (const s of stringValues(await inconnu.json())) assert.deepEqual(findJargon(s), [], `réglage inconnu : « ${s} »`);
  } finally { app.closeAllConnections(); app.close(); await removeTree(dir); }
});

test('import altéré : message humain, sans trace, rien n\'est écrit', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mar-conf-'));
  const app = await createApp({ dataDir: dir, ollamaUrl: 'http://127.0.0.1:9', windowSize: 4000, maxModelBytes: 1 << 20 });
  const url = await new Promise<string>((r) => app.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(app.address() as AddressInfo).port}`)));
  try {
    const bytes = Buffer.from('PK\u0003\u0004 ceci n\'est pas un vrai fichier .mar');
    const r = await fetch(`${url}/api/memory/import`, { method: 'POST', headers: { 'x-mar-app': '1', 'content-type': 'application/octet-stream' }, body: new Uint8Array(bytes) });
    const body = await r.json() as { error: string };
    assert.ok([422, 400].includes(r.status), `statut ${r.status}`);
    assert.match(body.error, /altéré|n'est pas un fichier \.mar/);
    assert.doesNotMatch(body.error, /\bat\b|Error|\.ts:|\.js:/);
    assert.deepEqual(findJargon(body.error), []);
    assert.equal(fs.existsSync(path.join(dir, 'sessions.json')), false, 'aucun état écrit');
  } finally { app.closeAllConnections(); app.close(); await removeTree(dir); }
});
