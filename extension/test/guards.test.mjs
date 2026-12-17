import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALLOWED_HOSTS } from '../lib/seal.mjs';

// Garde-fous statiques : ils figent dans le code les promesses faites à l'utilisateur.
// « N'envoie rien », « ne lit que quatre sites », « ne modifie aucune requête ». Une régression les fait échouer.

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const manifest = JSON.parse(read('manifest.json'));
const patterns = ALLOWED_HOSTS.map((h) => `https://${h}/*`);
/** Fichiers exécutés dans le navigateur (l'outil Node et les tests ne le sont pas). */
const RUNTIME = ['background.js', 'content.js', 'adapters.js', 'popup.js', 'popup.html', 'lib/seal.mjs'];

test('manifest : une seule permission (storage) et exactement les quatre sites de la liste blanche', () => {
  assert.deepEqual(manifest.permissions, ['storage']);
  assert.deepEqual([...manifest.host_permissions].sort(), [...patterns].sort());
  assert.deepEqual([...manifest.content_scripts[0].matches].sort(), [...patterns].sort());
});

test('manifest : aucune capacité de lecture ou de réécriture du réseau, aucun hôte large, aucun HTTP en clair', () => {
  const text = JSON.stringify(manifest);
  for (const forbidden of ['webRequest', 'declarativeNetRequest', 'webNavigation', 'cookies', 'scripting', 'tabs', 'nativeMessaging', 'proxy', 'externally_connectable', 'web_accessible_resources']) {
    assert.equal(text.includes(forbidden), false, `interdit dans le manifeste : ${forbidden}`);
  }
  assert.equal(/<all_urls>|\*:\/\/\*|http:\/\//.test(text), false, 'ni hôte large, ni HTTP en clair');
});

test('manifest : adaptateurs chargés avant le script de contenu ; service worker en module', () => {
  assert.deepEqual(manifest.content_scripts[0].js, ['adapters.js', 'content.js']);
  assert.equal(manifest.background.type, 'module');
  assert.equal(manifest.background.service_worker, 'background.js');
});

test('code exécuté dans le navigateur : aucun appel réseau, aucune évaluation dynamique, aucune API d\'onglets ni de cookies', () => {
  const banned = [
    /\bfetch\s*\(/, /XMLHttpRequest/, /WebSocket/, /sendBeacon/, /\beval\s*\(/, /new Function/, /importScripts/,
    /\bhttps?:\/\//, /<script>/, /chrome\.(tabs|cookies|scripting|webRequest|declarativeNetRequest|identity)\b/
  ];
  for (const file of RUNTIME) {
    const src = read(file);
    for (const re of banned) assert.equal(re.test(src), false, `${file} ne doit pas contenir ${re}`);
  }
});

test('adaptateurs : un par site autorisé, aucun site en plus ni en moins', () => {
  const adapters = new Function(read('adapters.js') + '\nreturn MARAdapters;')();
  assert.deepEqual(Object.keys(adapters).sort(), [...ALLOWED_HOSTS].sort());
  for (const [host, a] of Object.entries(adapters)) assert.ok(a.user && a.assistant && a.busy, `adaptateur incomplet : ${host}`);
});
