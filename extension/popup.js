// Popup : affiche l'état du journal et propose export, vérification et vidage. Toutes les données passent par le
// service worker (seul à écrire). Script classique : la CSP de l'extension interdit le JavaScript en ligne.
const $ = (id) => document.getElementById(id);
const ask = (msg) => chrome.runtime.sendMessage(msg);

async function refresh() {
  const r = await ask({ type: 'mar-observer:status' });
  if (!r?.ok) {
    $('status').textContent = 'Journal indisponible : ' + (r?.reason ?? 'erreur inconnue');
    return;
  }
  const chain = r.intact ? 'intacte' : `ALTÉRÉE (${r.reason})`;
  $('status').textContent = `${r.count} échange(s) scellé(s). Chaîne : ${chain}.`;
}

$('verify').addEventListener('click', refresh);

$('export').addEventListener('click', async () => {
  const r = await ask({ type: 'mar-observer:export' });
  if (!r?.ok) {
    $('status').textContent = 'Export impossible : ' + (r?.reason ?? 'erreur inconnue');
    return;
  }
  const url = URL.createObjectURL(new Blob([JSON.stringify(r.file, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `mar-observateur-${r.file.exportedAt.slice(0, 10)}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

$('clear').addEventListener('click', async () => {
  if (!confirm("Supprimer tout le journal de ce navigateur ? Exportez-le d'abord si vous voulez le garder.")) return;
  await ask({ type: 'mar-observer:clear' });
  await refresh();
});

refresh();
