const $ = (id) => document.getElementById(id);
const H = { 'x-mar-app': '1' };
let session = null, busy = false;
const newId = () => 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

async function api(path, opts = {}) {
  const r = await fetch(path, { ...opts, headers: { ...H, ...(opts.headers || {}) } });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || ('HTTP ' + r.status));
  return data;
}

const WINDOWS = [2000, 4000, 8000, 16000, 32000, 64000, 128000];
const winSize = () => WINDOWS[Number($('win').value)];
async function updateWindow() {
  $('win-val').textContent = winSize(); const box = $('win-warn');
  try { const c = await api('/api/window-check?size=' + winSize()); box.hidden = c.ok; box.textContent = c.warnings.join(' '); }
  catch (e) { box.hidden = false; box.textContent = e.message; }
}
$('win').oninput = () => { $('win-auto').checked = false; updateWindow(); }; // le curseur reprend toujours la main
function bubble(role, text, meta) {
  const d = document.createElement('div'); d.className = 'msg ' + role; d.textContent = text;
  if (meta) { const m = document.createElement('div'); m.className = 'meta'; m.textContent = meta; d.appendChild(m); }
  $('log').appendChild(d); $('log').scrollTop = $('log').scrollHeight; return d;
}
function setBadge(state, text) { const b = $('badge'); b.className = state; b.textContent = text; }

async function refreshStatus() {
  try {
    const s = await api('/api/status');
    $('engine-state').textContent = s.ollama ? 'Ollama connecté' + (s.regulated ? ' · mode régulé' : '') : 'Ollama injoignable (' + s.ollamaUrl + ')';
  } catch (e) { $('engine-state').textContent = e.message; }
}
async function refreshModels() {
  const sel = $('model'), keep = sel.value; sel.textContent = '';
  const m = await api('/api/models');
  for (const x of m.engine) { const o = document.createElement('option'); o.value = o.textContent = x.name; sel.appendChild(o); }
  if (keep) sel.value = keep;
  if (!m.engine.length) { const o = document.createElement('option'); o.textContent = m.error || 'aucun modèle'; o.value = ''; sel.appendChild(o); }
  const list = $('model-list'); list.textContent = '';
  const add = (t) => { const p = document.createElement('div'); p.textContent = t; list.appendChild(p); };
  m.engine.forEach((x) => add('Ollama · ' + x.name));
  m.uploaded.forEach((u) => add('Téléversé · ' + u.file + ' · ' + (u.bytes / 2 ** 30).toFixed(2) + ' Go · sha256 ' + u.sha256.slice(0, 12) + '…'));
  if (!m.engine.length && !m.uploaded.length) add(m.error || 'Aucun modèle pour l’instant.');
}
async function refreshSessions() {
  const { sessions } = await api('/api/sessions'); const box = $('sessions'); box.textContent = '';
  for (const s of sessions.reverse()) {
    const d = document.createElement('div'); d.className = 'sess' + (s.id === session ? ' on' : ''); d.textContent = s.title; d.title = s.title;
    d.onclick = () => openSession(s.id); box.appendChild(d);
  }
}
async function openSession(id) {
  session = id; $('log').textContent = ''; setBadge('', '…');
  const r = await api('/api/sessions/' + encodeURIComponent(id));
  if (!r.verified) { setBadge('bad', 'chaîne invalide'); bubble('assistant', 'Cette conversation ne passe plus la vérification : ' + r.error); return refreshSessions(); }
  r.messages.forEach((m) => bubble(m.role, m.content));
  setBadge('ok', r.head ? 'vérifiée' : 'nouvelle'); $('chain').textContent = r.head ? 'tête ' + r.head.hash.slice(0, 12) + '… · profondeur ' + r.head.depth : '';
  refreshSessions();
}
$('new').onclick = () => { session = newId(); $('log').textContent = ''; setBadge('', 'nouvelle'); $('chain').textContent = ''; refreshSessions(); $('input').focus(); };

$('form').onsubmit = async (e) => {
  e.preventDefault(); if (busy) return;
  const text = $('input').value.trim(); const model = $('model').value;
  if (!text) return; if (!model) return bubble('assistant', 'Aucun modèle sélectionné : ouvrez « Modèles ».');
  if (!session) session = newId();
  busy = true; $('send').disabled = true; $('input').value = '';
  bubble('user', text); const wait = bubble('assistant', 'Le modèle réfléchit… (un premier appel peut charger le modèle en mémoire : plusieurs secondes)');
  try {
    const t = await api('/api/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify($('win-auto').checked ? { session, model, message: text, auto: true } : { session, model, message: text, windowSize: winSize() }) });
    wait.textContent = t.text;
    const m = document.createElement('div'); m.className = 'meta';
    m.textContent = 'checkpoint ' + t.depth + ' · ' + t.hash.slice(0, 12) + '… · contexte ' + t.contextMessages + '/' + t.totalMessages + ' msg · prefill ' + (t.promptTokens ?? '?') + ' tok' + (t.saved ? '' : ' · NON ENREGISTRÉ SUR DISQUE');
    wait.appendChild(m); setBadge('ok', 'vérifiée'); $('chain').textContent = 'tête ' + t.hash.slice(0, 12) + '… · profondeur ' + t.depth;
    refreshSessions();
  } catch (err) { wait.textContent = 'Échec : ' + err.message + ' (rien n’a été scellé pour ce message)'; wait.classList.add('err'); }
  finally { busy = false; $('send').disabled = false; $('input').focus(); }
};
$('input').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('form').requestSubmit(); } });



// --- onglets ---------------------------------------------------------------------------------------------------
document.querySelectorAll('#tabs button').forEach((b) => b.onclick = () => {
  const t = b.dataset.tab; document.querySelector('main').dataset.tab = t;
  document.querySelectorAll('#tabs button').forEach((x) => x.classList.toggle('on', x === b));
  $('tab-memory').hidden = t !== 'memory'; $('tab-proxy').hidden = t !== 'proxy';
  if (t === 'proxy') refreshProxy();
});

// --- Mémoire : fichier .mar ------------------------------------------------------------------------------------
const plural = (n, one, many) => n + ' ' + (n > 1 ? (many || one + 's') : one);
async function saveFile(blob, name, handle) {
  if (handle) { const w = await handle.createWritable(); await w.write(blob); await w.close(); return; }
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
$('mem-export').onclick = async () => {
  const msg = $('mem-export-msg'); msg.className = 'note'; msg.textContent = '';
  const all = $('mem-all').checked;
  if (!all && !session) { msg.textContent = 'Ouvrez une conversation, ou cochez « Inclure tout mon historique ».'; return; }
  const name = 'assistant-' + new Date().toISOString().slice(0, 10) + '.mar'; let handle = null;
  if (window.showSaveFilePicker) { // fenêtre « Enregistrer sous… » du système (appelée en premier : elle exige un clic récent)
    try { handle = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: 'Fichier MAR', accept: { 'application/octet-stream': ['.mar'] } }] }); }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  try {
    const q = all ? 'all=1' : 'session=' + encodeURIComponent(session);
    const scan = await api('/api/memory/scan?' + q);
    if (all && !confirm("J'ai trouvé " + plural(scan.sessions, 'conversation') + ' (' + plural(scan.messages, 'message') + ' au total). Tout inclure dans le fichier ?')) return;
    let media = 0;
    if (scan.media > 0) media = confirm("J'ai trouvé " + plural(scan.media, scan.images === scan.media ? 'image' : 'média') + '. Les inclure dans le fichier (plus lourd) ?\nOK : les inclure.  Annuler : ne garder que leur empreinte (plus léger).') ? 1 : 0;
    const r = await fetch('/api/memory/export?' + q + '&media=' + media, { headers: H });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'HTTP ' + r.status);
    await saveFile(await r.blob(), name, handle);
    msg.className = 'note'; msg.style.color = 'var(--ok)'; msg.textContent = '✓ Fichier enregistré : ' + plural(scan.sessions, 'conversation') + ', ' + plural(scan.messages, 'message') + '.';
  } catch (e) { msg.style.color = 'var(--bad)'; msg.textContent = '✗ ' + e.message; }
};
async function importMar(file) {
  const box = $('mem-import-msg'); box.style.color = ''; box.textContent = 'Vérification de ' + file.name + '…';
  const post = async (mode) => { const r = await fetch('/api/memory/import?onConflict=' + mode, { method: 'POST', headers: { ...H, 'content-type': 'application/octet-stream' }, body: file }); return { status: r.status, data: await r.json().catch(() => ({})) }; };
  try {
    let r = await post('abort');
    if (r.status === 409 && r.data.conflict && confirm(r.data.error.replace(/ \(aucune.*$/, '') + '\n\nGarder ma version locale de cette conversation et importer le reste ?')) r = await post('keep');
    if (r.status !== 200) { box.style.color = 'var(--bad)'; box.textContent = '✗ ' + (r.data.error || 'import refusé'); return; }
    const d = r.data; box.style.color = 'var(--ok)';
    box.textContent = '✓ ' + plural(d.imported, 'conversation importée', 'conversations importées') + ' (' + plural(d.messagesAdded, 'message ajouté', 'messages ajoutés') + ').' + (d.kept ? ' ' + plural(d.kept, 'conversation locale conservée', 'conversations locales conservées') + '.' : '') + (d.missingMedia ? ' ' + plural(d.missingMedia, 'média manquant', 'médias manquants') + '.' : '');
    refreshSessions();
  } catch (e) { box.style.color = 'var(--bad)'; box.textContent = '✗ ' + e.message; }
}
$('mem-import').onclick = () => $('mem-file').click();
$('mem-file').onchange = () => { const f = $('mem-file').files[0]; $('mem-file').value = ''; if (f) importMar(f); };
const drop = $('mem-drop');
['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
drop.addEventListener('drop', (e) => { const f = e.dataTransfer.files[0]; if (f) importMar(f); });

// --- Proxy -----------------------------------------------------------------------------------------------------
async function refreshProxy() {
  try {
    const p = await api('/api/proxy');
    $('px-state').innerHTML = '<span class="dot' + (p.active ? ' on' : '') + '"></span>' + (p.active ? 'Actif' : 'Inactif');
    $('px-toggle').textContent = p.active ? 'Arrêter le Proxy' : 'Démarrer le Proxy';
    $('px-urlrow').hidden = !p.active; $('px-url').textContent = p.url || '';
    $('px-info').textContent = 'API cible : ' + p.upstream + (p.keyConfigured ? ' (clé lue dans l’environnement)' : '') + ' · fenêtre ' + p.windowSize + ' tokens.' + (p.active ? ' Dans votre application, choisissez « OpenAI compatible » et collez l’adresse ci-dessus (clé quelconque).' : '');
  } catch (e) { $('px-info').textContent = e.message; }
}
$('px-toggle').onclick = async () => {
  $('px-toggle').disabled = true;
  try { const p = await api('/api/proxy'); await api(p.active ? '/api/proxy/stop' : '/api/proxy/start', { method: 'POST' }); }
  catch (e) { $('px-info').textContent = '✗ ' + e.message; $('px-toggle').disabled = false; return; }
  $('px-toggle').disabled = false; refreshProxy();
};
$('px-copy').onclick = async () => {
  const t = $('px-url').textContent;
  try { await navigator.clipboard.writeText(t); } catch (e) { const r = document.createRange(); r.selectNodeContents($('px-url')); getSelection().removeAllRanges(); getSelection().addRange(r); document.execCommand('copy'); }
  $('px-copy').textContent = 'Copié ✓'; setTimeout(() => ($('px-copy').textContent = 'Copier'), 1500);
};

$('open-models').onclick = () => { $('models-dlg').showModal(); refreshModels(); };
$('close-models').onclick = () => $('models-dlg').close();
$('upload').onclick = () => {
  const f = $('file').files[0]; const msg = $('up-msg'); msg.className = 'note';
  if (!f) { msg.textContent = 'Choisissez un fichier .gguf.'; return; }
  const q = new URLSearchParams({ name: f.name }); const exp = $('expected').value.trim(); if (exp) q.set('sha256', exp);
  const xhr = new XMLHttpRequest(); xhr.open('POST', '/api/models/upload?' + q); xhr.setRequestHeader('x-mar-app', '1');
  const prog = $('prog'); prog.hidden = false; prog.value = 0; $('upload').disabled = true;
  xhr.upload.onprogress = (ev) => { if (ev.lengthComputable) { prog.max = ev.total; prog.value = ev.loaded; msg.textContent = (ev.loaded / 2 ** 30).toFixed(2) + ' / ' + (ev.total / 2 ** 30).toFixed(2) + ' Go'; } };
  xhr.onload = async () => {
    $('upload').disabled = false; const d = JSON.parse(xhr.responseText || '{}');
    if (xhr.status !== 201) { msg.className = 'err'; msg.textContent = 'Refusé : ' + (d.error || xhr.status); return; }
    msg.textContent = 'Reçu et vérifié (sha256 ' + d.sha256.slice(0, 12) + '…). Enregistrement dans Ollama…';
    try { const r = await api('/api/models/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ file: d.file }) }); msg.textContent = 'Modèle prêt : ' + r.model; await refreshModels(); }
    catch (err) { msg.className = 'err'; msg.textContent = 'Fichier gardé, mais Ollama a refusé : ' + err.message; }
  };
  xhr.onerror = () => { $('upload').disabled = false; msg.className = 'err'; msg.textContent = 'Connexion interrompue : relancez le téléversement.'; };
  xhr.send(f);
};

$('mem-turns').onclick = async () => {
  const box = $('mem-turns-list'); box.replaceChildren();
  if (!session) { box.textContent = 'Ouvrez d\'abord une conversation.'; return; }
  try {
    const r = await api('/api/memory/turns?session=' + encodeURIComponent(session));
    const head = document.createElement('div'); head.className = 'note'; head.style.color = r.ok ? 'var(--ok)' : 'var(--bad)';
    head.textContent = r.ok ? '✓ Journal intact : ' + plural(r.turns.length, 'tour') : '✗ Journal altéré : ' + r.error; box.append(head);
    for (const t of r.turns) {
      const d = document.createElement('details'); d.style.margin = '8px 0';
      const sm = document.createElement('summary'); sm.textContent = '#' + t.seq + ' · ' + (t.model || 'modèle non déclaré') + ' · ' + t.question.slice(0, 70); d.append(sm);
      const mk = (label, text) => { const p = document.createElement('pre'); p.style.whiteSpace = 'pre-wrap'; p.textContent = label + '\n' + text; d.append(p); };
      mk('Entrée envoyée au modèle (fenêtre ' + t.windowSize + ') :', t.sent.map((m) => '[' + m.role + '] ' + m.content).join('\n\n'));
      mk('Réponse :', t.answer);
      mk('Vérification :', 'checkpoint ' + (t.checkpoint || 'non scellé') + '\nentrée ' + t.inputHash + '\nsortie ' + t.outputHash);
      box.append(d);
    }
  } catch (e) { box.textContent = '✗ ' + e.message; }
};
$('mem-audit').onclick = async () => {
  const msg = $('mem-audit-msg'); msg.style.color = ''; msg.textContent = 'Génération…';
  try {
    const r = await api('/api/memory/audit', { method: 'POST' });
    msg.style.color = r.ok ? 'var(--ok)' : 'var(--bad)';
    msg.textContent = (r.ok ? '✓ Audit généré et revérifié : ' : '✗ ') + (r.ok ? plural(r.turns, 'tour') + ', dont ' + r.journaled + ' avec entrée journalisée. Dossier : ' + r.auditDir : r.error);
    $('mem-audit-dl').hidden = !r.ok;
  } catch (e) { msg.style.color = 'var(--bad)'; msg.textContent = '✗ ' + e.message; }
};
(async () => { try { const s = await api('/api/status'); const i = WINDOWS.indexOf(s.windowSize); $('win').value = i >= 0 ? i : 1; } catch (e) {} updateWindow(); await refreshStatus(); await refreshModels().catch(() => {}); await refreshSessions().catch(() => {}); })();
