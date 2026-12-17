// Service worker de MAR Observateur. Seul écrivain du journal : les écritures sont sérialisées pour que deux
// échanges reçus en même temps ne cassent jamais la chaîne. Aucun appel réseau dans ce fichier.
import { FORMAT, appendExchange, exportFile, verifyJournal } from './lib/seal.mjs';

const KEY = 'journal';
let queue = Promise.resolve();

/** Exécute `fn` après la précédente écriture, même si celle-ci a échoué. */
function serial(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

async function load() {
  const stored = await chrome.storage.local.get(KEY);
  return Array.isArray(stored[KEY]) ? stored[KEY] : [];
}

async function handle(msg) {
  switch (msg.type) {
    case 'mar-observer:exchange':
      return serial(async () => {
        const { journal, added } = await appendExchange(await load(), msg.exchange);
        if (added) await chrome.storage.local.set({ [KEY]: journal });
        return { ok: true, added };
      });
    case 'mar-observer:status': {
      const journal = await load();
      const v = await verifyJournal(journal);
      return { ok: true, count: journal.length, intact: v.ok, reason: v.ok ? null : `rang ${v.index} : ${v.reason}` };
    }
    case 'mar-observer:export':
      return { ok: true, format: FORMAT, file: exportFile(await load(), new Date().toISOString()) };
    case 'mar-observer:clear':
      return serial(async () => {
        await chrome.storage.local.set({ [KEY]: [] });
        return { ok: true };
      });
    default:
      return { ok: false, reason: 'message inconnu' };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Seules nos propres pages (popup) et nos scripts de contenu peuvent écrire. Aucune page web n'a de canal (pas d'externally_connectable).
  if (sender.id !== chrome.runtime.id || typeof msg?.type !== 'string') return false;
  handle(msg)
    .then(sendResponse)
    .catch((err) => sendResponse({ ok: false, reason: String(err?.message ?? err) }));
  return true; // réponse asynchrone
});
