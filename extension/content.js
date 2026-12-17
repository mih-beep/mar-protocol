// Script de contenu : lit la dernière question et la dernière réponse une fois la génération terminée, puis les
// envoie au service worker. Il ne modifie jamais la page et n'effectue aucune requête réseau.
// Les sélecteurs viennent de adapters.js (non vérifiés, voir ce fichier).
(function observeConversation() {
  const adapter = MARAdapters[location.hostname];
  if (!adapter) return;

  let timer = null;
  let lastSent = '';

  /** Retourne la dernière paire question/réponse si la génération est terminée et que les deux listes se correspondent. */
  function readPair() {
    const users = document.querySelectorAll(adapter.user);
    const replies = document.querySelectorAll(adapter.assistant);
    if (users.length === 0 || users.length !== replies.length) return null;
    if (adapter.busy && document.querySelector(adapter.busy)) return null; // réponse encore en cours
    const user = users[users.length - 1].innerText.trim();
    const assistant = replies[replies.length - 1].innerText.trim();
    return user && assistant ? { user, assistant } : null;
  }

  function scan() {
    timer = null;
    const pair = readPair();
    if (!pair) return;
    const key = pair.user + '\u0000' + pair.assistant;
    if (key === lastSent) return;
    chrome.runtime.sendMessage(
      { type: 'mar-observer:exchange', exchange: { host: location.hostname, ...pair, observedAt: new Date().toISOString() } },
      (response) => {
        void chrome.runtime.lastError; // lu pour éviter un avertissement si le service worker est indisponible
        if (response?.ok) lastSent = key; // sinon on réessaiera à la prochaine modification de la page
      }
    );
  }

  // Une page qui se redessine déclenche beaucoup d'événements : on attend 1,5 s de calme avant de lire.
  new MutationObserver(() => {
    clearTimeout(timer);
    timer = setTimeout(scan, 1500);
  }).observe(document.body, { childList: true, subtree: true, characterData: true });
})();
