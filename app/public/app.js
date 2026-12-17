const $ = (id) => document.getElementById(id);
const H = { 'x-mar-app': '1' };
let session = null, busy = false, mode = 'debutant', settings = null;
const newId = () => 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const plural = (n, one, many) => n + ' ' + (n > 1 ? (many || one + 's') : one);
const fmt = (n) => Number(n || 0).toLocaleString('fr-FR');

/** Texte réservé au mode expert : marqué data-expert, caché en mode débutant. */
function expertSpan(text) { const s = document.createElement('span'); s.dataset.expert = ''; s.textContent = text; return s; }

async function api(path, opts = {}) {
  const r = await fetch(path, { ...opts, headers: { ...H, ...(opts.headers || {}) } });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || ('Erreur ' + r.status));
  return data;
}
const putSettings = (patch) => api('/api/settings', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) });

// --- Mode débutant / expert ----------------------------------------------------------------------------------------
function applyMode(m) {
  mode = m === 'expert' ? 'expert' : 'debutant';
  document.body.dataset.mode = mode;
  $('mode').textContent = mode === 'expert' ? 'Mode : expert' : 'Mode : débutant';
}
$('mode').onclick = async () => {
  try { settings = await putSettings({ mode: mode === 'expert' ? 'debutant' : 'expert' }); applyMode(settings.mode); renderRag(); refreshProxy(); refreshStats(); }
  catch (e) { $('rag-note').textContent = e.message; }
};

// --- Mémoire active (fenêtre) ----------------------------------------------------------------------------------------
const WINDOWS = [2000, 4000, 8000, 16000, 32000, 64000, 128000];
const MEM_ACTIVE = [['Éco', 2000], ['Équilibré', 4000], ['Profond', 16000], ['Max', 32000]];
const winSize = () => WINDOWS[Number($('win').value)];
async function updateWindow() {
  $('win-val').textContent = winSize(); const box = $('win-warn');
  try { const c = await api('/api/window-check?size=' + winSize()); box.hidden = c.ok; box.textContent = c.warnings.join(' '); }
  catch (e) { box.hidden = false; box.textContent = e.message; }
  paintMemActive();
}
function paintMemActive() {
  document.querySelectorAll('.mem-btn').forEach((b) => b.classList.toggle('on', Number(b.dataset.size) === winSize()));
}
function setWindow(size) {
  const i = WINDOWS.indexOf(size); if (i >= 0) $('win').value = i;
  $('win-auto').checked = false; updateWindow();
}
function buildMemActive() {
  for (const host of [$('mem-active'), $('home-mem-active')]) {
    host.textContent = '';
    for (const [label, size] of MEM_ACTIVE) {
      const b = document.createElement('button'); b.className = 'mem-btn'; b.dataset.size = String(size);
      b.textContent = label + ' · ' + fmt(size) + ' mots'; b.onclick = () => setWindow(size); host.append(b);
    }
  }
}
$('win').oninput = () => { $('win-auto').checked = false; updateWindow(); }; // le curseur reprend toujours la main

// --- Bulles de conversation ------------------------------------------------------------------------------------------
function bubble(role, text, meta) {
  const d = document.createElement('div'); d.className = 'msg ' + role; d.textContent = text;
  if (meta) { const m = document.createElement('div'); m.className = 'meta'; m.append(...meta); d.appendChild(m); }
  $('log').appendChild(d); $('log').scrollTop = $('log').scrollHeight; return d;
}
function setBadge(state, text) { const b = $('badge'); b.className = state; b.textContent = text; }

// --- Moteur, modèles, conversations -----------------------------------------------------------------------------------
async function refreshStatus() {
  try {
    const s = await api('/api/status');
    $('engine-state').textContent = s.ollama ? 'Moteur de réponses prêt' + (s.regulated ? ' · mode régulé' : '') : 'Le moteur de réponses ne répond pas : vérifiez qu’il est lancé.';
  } catch (e) { $('engine-state').textContent = e.message; }
}
async function refreshModels() {
  const sel = $('model'), keep = sel.value; sel.textContent = '';
  const m = await api('/api/models');
  for (const x of m.engine) { const o = document.createElement('option'); o.value = o.textContent = x.name; sel.appendChild(o); }
  if (keep) sel.value = keep;
  if (!m.engine.length) { const o = document.createElement('option'); o.textContent = m.error || 'aucun modèle'; o.value = ''; sel.appendChild(o); }
  const list = $('model-list'); list.textContent = '';
  const add = (t, extra) => { const p = document.createElement('div'); p.textContent = t; if (extra) p.append(expertSpan(extra)); list.appendChild(p); };
  m.engine.forEach((x) => add('Moteur · ' + x.name));
  m.uploaded.forEach((u) => add('Téléversé · ' + u.file + ' · ' + (u.bytes / 2 ** 30).toFixed(2) + ' Go', ' · sha256 ' + u.sha256.slice(0, 12) + '…'));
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
  session = id; $('log').textContent = ''; setBadge('', '…'); showTab('chat');
  const r = await api('/api/sessions/' + encodeURIComponent(id));
  if (!r.verified) { setBadge('bad', 'altérée'); bubble('assistant', 'Cette conversation ne passe plus la vérification. Rien n’a été modifié par MAR.', null); return refreshSessions(); }
  r.messages.forEach((m) => bubble(m.role, m.content));
  setBadge('ok', r.head ? 'vérifiée' : 'nouvelle');
  $('chain').textContent = r.head ? 'profondeur ' + r.head.depth : '';
  refreshSessions();
}
$('new').onclick = () => { session = newId(); showTab('chat'); $('log').textContent = ''; setBadge('', 'nouvelle'); $('chain').textContent = ''; refreshSessions(); $('input').focus(); };

// --- Retours 👍 / 👎 et statistiques « En chiffres » ----------------------------------------------------------------
async function vote(tourId, v) {
  try { await api('/api/stats/feedback', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tourId, vote: v }) }); }
  catch (e) { $('stats-compare').textContent = e.message; return; }
  refreshTours(); refreshStats();
}
function voteButtons(tourId, current) {
  const row = document.createElement('span'); row.className = 'row'; row.style.margin = '0';
  for (const [v, label] of [['up', '👍'], ['down', '👎']]) {
    const b = document.createElement('button'); b.className = 'vote' + (current === v ? ' on' : ''); b.textContent = label;
    b.title = v === 'up' ? 'Utile' : 'Pas utile'; b.onclick = () => vote(tourId, v); row.append(b);
  }
  return row;
}
async function refreshStats() {
  const range = $('stats-range').value;
  try {
    const s = await api('/api/stats?range=' + range);
    const label = { today: 'Aujourd’hui', week: '7 derniers jours', month: '30 derniers jours', all: 'Au total' }[range];
    $('stats-headline').textContent = label + ' : ≈ ' + fmt(s.savedWords) + ' mots économisés · ' + plural(s.verifications.ok, 'vérification réussie', 'vérifications réussies');
    const without = s.comparison.withoutMemoryWords, withMem = s.comparison.withMemoryWords;
    $('bar-without').firstElementChild.style.width = without > 0 ? '100%' : '0%';
    $('bar-with').firstElementChild.style.width = without > 0 ? Math.round((withMem / without) * 100) + '%' : '0%';
    const pct = Math.round(s.comparison.savedRatio * 100);
    let text = 'Sans mémoire : ≈ ' + fmt(without) + ' mots · avec mémoire : ≈ ' + fmt(withMem) + ' mots · économie : ' + pct + ' %';
    if (s.feedback.positiveRatio !== null) text += ' · ' + Math.round(s.feedback.positiveRatio * 100) + ' % de retours positifs (vos votes)';
    if (s.incomplete > 0) text += ' · ' + plural(s.incomplete, 'échange non mesuré', 'échanges non mesurés') + ' (le moteur n’a pas renvoyé ses compteurs)';
    $('stats-compare').textContent = text;
    $('stats-expert').textContent = 'Détail : ' + JSON.stringify(s.raw || {});
  } catch (e) { $('stats-compare').textContent = e.message; }
}
async function refreshTours() {
  const box = $('home-tours'); box.textContent = '';
  try {
    const { tours } = await api('/api/stats/tours?range=all&limit=8');
    if (!tours.length) { box.textContent = 'Aucun échange pour l’instant.'; return; }
    for (const t of tours) {
      const row = document.createElement('div'); row.className = 'tour';
      const when = document.createElement('span'); when.textContent = new Date(t.time).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' });
      const words = document.createElement('span'); words.textContent = t.savedWords === null ? 'économie non mesurée' : '≈ ' + fmt(t.savedWords) + ' mots économisés';
      const checks = document.createElement('span'); checks.textContent = plural(t.verifications.ok, 'vérification réussie', 'vérifications réussies');
      row.append(when, words, checks, voteButtons(t.id, t.feedback));
      box.append(row);
    }
  } catch (e) { box.textContent = e.message; }
}

// --- Conversation ------------------------------------------------------------------------------------------------------
$('form').onsubmit = async (e) => {
  e.preventDefault(); if (busy) return;
  const text = $('input').value.trim(); const model = $('model').value;
  if (!text) return; if (!model) return bubble('assistant', 'Aucun modèle sélectionné : ouvrez « Modèles ».');
  if (!session) session = newId();
  busy = true; $('send').disabled = true; $('input').value = '';
  bubble('user', text); const wait = bubble('assistant', 'Le modèle réfléchit… (le premier message peut prendre plusieurs secondes, le temps de charger le modèle)');
  try {
    const t = await api('/api/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify($('win-auto').checked ? { session, model, message: text, auto: true } : { session, model, message: text, windowSize: winSize() }) });
    wait.textContent = t.text;
    const m = document.createElement('div'); m.className = 'meta';
    m.append((t.saved ? 'Enregistrée et vérifiée' : 'Réponse non enregistrée sur le disque') + ' · ', voteButtons(t.hash, null));
    m.append(expertSpan(' · checkpoint ' + t.depth + ' · ' + t.hash.slice(0, 12) + '… · contexte ' + t.contextMessages + '/' + t.totalMessages + ' msg · prefill ' + (t.promptTokens ?? '?') + ' tok'));
    wait.appendChild(m); setBadge(t.saved ? 'ok' : 'bad', t.saved ? 'vérifiée' : 'non enregistrée');
    $('chain').textContent = 'profondeur ' + t.depth;
    refreshSessions(); refreshStats(); refreshTours();
  } catch (err) { wait.textContent = 'Échec : ' + err.message + ' Rien n’a été enregistré pour ce message.'; wait.classList.add('err'); }
  finally { busy = false; $('send').disabled = false; $('input').focus(); }
};
$('input').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('form').requestSubmit(); } });

// --- Onglets ---------------------------------------------------------------------------------------------------------
function showTab(t) {
  document.querySelector('main').dataset.tab = t;
  document.querySelectorAll('#tabs button').forEach((x) => x.classList.toggle('on', x.dataset.tab === t));
  $('tab-home').hidden = t !== 'home'; $('tab-memory').hidden = t !== 'memory'; $('tab-proxy').hidden = t !== 'proxy'; $('tab-help').hidden = t !== 'help';
  if (t === 'home') { refreshStats(); refreshTours(); refreshMemory().catch(() => {}); }
  if (t === 'memory') refreshMemory().catch(() => {});
  if (t === 'proxy') refreshProxy();
}
document.querySelectorAll('#tabs button').forEach((b) => b.onclick = () => showTab(b.dataset.tab));
$('stats-range').onchange = () => refreshStats();
$('home-mem-tab').onclick = () => showTab('memory');
$('home-help').onclick = (e) => { e.preventDefault(); showTab('help'); };

// --- Mémoire : état, export, import ------------------------------------------------------------------------------------
async function refreshMemory() {
  const pill = $('home-mem');
  const { sessions } = await api('/api/sessions');
  $('mem-empty').hidden = sessions.length > 0;
  if (!sessions.length) { pill.className = 'pill'; pill.textContent = '○ Aucune archive'; return; }
  let bad = 0;
  for (const s of sessions) { const r = await api('/api/sessions/' + encodeURIComponent(s.id)).catch(() => ({ verified: false })); if (!r.verified) bad++; }
  pill.className = 'pill ' + (bad ? 'bad' : 'ok');
  pill.textContent = bad ? '✗ Altérée : une conversation ne passe plus la vérification' : '✓ Vérifiée : ' + plural(sessions.length, 'conversation');
}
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
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Erreur ' + r.status);
    await saveFile(await r.blob(), name, handle);
    msg.className = 'note'; msg.style.color = 'var(--ok)'; msg.textContent = '✓ Fichier enregistré : ' + plural(scan.sessions, 'conversation') + ', ' + plural(scan.messages, 'message') + '.';
  } catch (e) { msg.style.color = 'var(--bad)'; msg.textContent = '✗ ' + e.message; }
};
async function importMar(file) {
  const box = $('mem-import-msg'); box.style.color = ''; box.textContent = 'Vérification de ' + file.name + '…';
  const post = async (conflict) => { const r = await fetch('/api/memory/import?onConflict=' + conflict, { method: 'POST', headers: { ...H, 'content-type': 'application/octet-stream' }, body: file }); return { status: r.status, data: await r.json().catch(() => ({})) }; };
  try {
    let r = await post('abort');
    if (r.status === 409 && r.data.conflict && confirm(r.data.error.replace(/ \(aucune.*$/, '') + '\n\nGarder ma version locale de cette conversation et importer le reste ?')) r = await post('keep');
    if (r.status !== 200) { box.style.color = 'var(--bad)'; box.textContent = '✗ ' + (r.data.error || 'import refusé'); return; }
    const d = r.data; box.style.color = 'var(--ok)';
    box.textContent = '✓ Vérifiée · ' + plural(d.imported, 'conversation importée', 'conversations importées') + ' (' + plural(d.messagesAdded, 'message ajouté', 'messages ajoutés') + ').' + (d.kept ? ' ' + plural(d.kept, 'conversation locale conservée', 'conversations locales conservées') + '.' : '') + (d.missingMedia ? ' ' + plural(d.missingMedia, 'média manquant', 'médias manquants') + '.' : '');
    refreshSessions(); refreshMemory().catch(() => {});
  } catch (e) { box.style.color = 'var(--bad)'; box.textContent = '✗ ' + e.message; }
}
$('mem-import').onclick = () => $('mem-file').click();
$('mem-file').onchange = () => { const f = $('mem-file').files[0]; $('mem-file').value = ''; if (f) importMar(f); };
const drop = $('mem-drop');
['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
drop.addEventListener('drop', (e) => { const f = e.dataTransfer.files[0]; if (f) importMar(f); });

// --- Passerelle ----------------------------------------------------------------------------------------------------------
function paintProxy(p, ids) {
  $(ids.state).innerHTML = '<span class="dot' + (p.active ? ' on' : '') + '"></span>' + (p.active ? 'Active' : 'Inactive');
  $(ids.toggle).textContent = p.active ? 'Arrêter la passerelle' : 'Démarrer la passerelle';
  $(ids.urlrow).hidden = !p.active; $(ids.url).textContent = p.url || '';
}
const PX = { state: 'px-state', toggle: 'px-toggle', urlrow: 'px-urlrow', url: 'px-url' };
const PX_HOME = { state: 'home-px-state', toggle: 'home-px-toggle', urlrow: 'home-px-urlrow', url: 'home-px-url' };
async function refreshProxy() {
  try {
    const p = await api('/api/proxy');
    paintProxy(p, PX); paintProxy(p, PX_HOME);
    $('px-info').textContent = p.active ? 'Dans votre application, choisissez « OpenAI compatible » et collez l’adresse ci-dessus (la clé peut être quelconque).' : '';
    $('px-info-expert').textContent = 'API cible : ' + p.upstream + (p.keyConfigured ? ' (clé lue dans l’environnement)' : '') + ' · mémoire active ' + p.windowSize + ' tokens.';
  } catch (e) { $('px-info').textContent = e.message; }
}
async function togglePx() {
  const btn = this; btn.disabled = true;
  try { const p = await api('/api/proxy'); await api(p.active ? '/api/proxy/stop' : '/api/proxy/start', { method: 'POST' }); }
  catch (e) { $('px-info').textContent = e.message; btn.disabled = false; return; }
  btn.disabled = false; refreshProxy();
}
$('px-toggle').onclick = togglePx; $('home-px-toggle').onclick = togglePx;
async function copyUrl(from, btn) {
  const t = $(from).textContent;
  try { await navigator.clipboard.writeText(t); } catch (e) { const r = document.createRange(); r.selectNodeContents($(from)); getSelection().removeAllRanges(); getSelection().addRange(r); document.execCommand('copy'); }
  btn.textContent = 'Copié ✓'; setTimeout(() => (btn.textContent = 'Copier'), 1500);
}
$('px-copy').onclick = function () { copyUrl('px-url', this); };
$('home-px-copy').onclick = function () { copyUrl('home-px-url', this); };

// --- Paramètres de recherche (moteurs) ------------------------------------------------------------------------------------
function renderRag() {
  const box = $('rag-options'); box.textContent = '';
  for (const o of settings.options) {
    const row = document.createElement('div'); row.className = 'row';
    const r = document.createElement('input'); r.type = 'radio'; r.name = 'rag'; r.value = o.id; r.checked = o.id === settings.rag; r.disabled = !o.available;
    r.onchange = async () => {
      try { settings = await putSettings({ rag: o.id }); $('rag-note').textContent = settings.ragNote || ''; renderRag(); }
      catch (e) { $('rag-note').textContent = e.message; r.checked = false; renderRag(); }
    };
    const label = document.createElement('label'); label.append(r, ' ' + o.label + ' — ' + o.help);
    row.append(label);
    if (!o.available && o.unavailableReason) { const why = document.createElement('div'); why.className = 'note'; why.style.width = '100%'; why.textContent = o.unavailableReason; row.append(why); }
    if (o.id === 'personnalise' && mode !== 'expert') {
      const link = document.createElement('a'); link.href = '#'; link.className = 'note'; link.textContent = 'Configurer un moteur avancé';
      link.onclick = async (e) => { e.preventDefault(); try { settings = await putSettings({ mode: 'expert' }); applyMode('expert'); renderRag(); refreshProxy(); } catch (err) { $('rag-note').textContent = err.message; } };
      row.append(link);
    }
    if (o.engine) row.append(expertSpan(' · ' + o.engine + (o.expertNote ? ' — ' + o.expertNote : '')));
    box.append(row);
  }
  $('rag-note').textContent = settings.ragNote || '';
  $('rag-expert').textContent = 'Moteur utilisé : ' + settings.engine + (settings.ragError ? ' · ' + settings.ragError : '');
}

// --- Modèles ---------------------------------------------------------------------------------------------------------------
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
    msg.textContent = 'Reçu et vérifié. Enregistrement dans le moteur…';
    try { const r = await api('/api/models/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ file: d.file }) }); msg.textContent = 'Modèle prêt : ' + r.model; await refreshModels(); }
    catch (err) { msg.className = 'err'; msg.textContent = 'Fichier gardé, mais le moteur a refusé : ' + err.message; }
  };
  xhr.onerror = () => { $('upload').disabled = false; msg.className = 'err'; msg.textContent = 'Connexion interrompue : relancez le téléversement.'; };
  xhr.send(f);
};

// --- Journal détaillé (expert) -------------------------------------------------------------------------------------------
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
      mk('Vérification (expert) :', 'checkpoint ' + (t.checkpoint || 'non scellé') + '\nentrée ' + t.inputHash + '\nsortie ' + t.outputHash);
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

// --- Premier lancement : trois écrans, mémorisés ---------------------------------------------------------------------
const ONB = [
  ['Bienvenue dans MAR', 'MAR garde vos conversations dans un fichier que vous contrôlez, sur cet ordinateur.'],
  ['Une mémoire vérifiée', 'Chaque échange est ajouté à la suite et vérifié. Si quelqu’un modifie la mémoire en secret, MAR le voit.'],
  ['À vous de choisir', 'Le mode débutant suffit pour l’essentiel. Le mode expert montre les détails. Vous changez quand vous voulez, en bas à gauche.'],
];
let onbStep = 0;
function showOnb(i) {
  onbStep = i;
  $('onb-title').textContent = ONB[i][0]; $('onb-text').textContent = ONB[i][1];
  $('onb-step').textContent = (i + 1) + ' / ' + ONB.length;
  $('onb-prev').disabled = i === 0; $('onb-next').textContent = i === ONB.length - 1 ? 'Commencer' : 'Suivant';
}
function finishOnb() { try { localStorage.setItem('mar-onboarded', '1'); } catch (e) { /* stockage indisponible : l'écran reviendra */ } $('onb').close(); }
$('onb-prev').onclick = () => showOnb(Math.max(0, onbStep - 1));
$('onb-next').onclick = () => (onbStep === ONB.length - 1 ? finishOnb() : showOnb(onbStep + 1));
function maybeOnboard() {
  let seen = false; try { seen = localStorage.getItem('mar-onboarded') === '1'; } catch (e) { seen = false; }
  if (!seen) { showOnb(0); $('onb').showModal(); }
}

// --- Démarrage -------------------------------------------------------------------------------------------------------------
(async () => {
  buildMemActive();
  try { settings = await api('/api/settings'); applyMode(settings.mode); renderRag(); } catch (e) { $('rag-note').textContent = e.message; applyMode('debutant'); }
  try { const s = await api('/api/status'); const i = WINDOWS.indexOf(s.windowSize); $('win').value = i >= 0 ? i : 1; } catch (e) { /* valeur par défaut */ }
  await updateWindow();
  await refreshStatus();
  await refreshModels().catch(() => {});
  await refreshSessions().catch(() => {});
  await refreshProxy();
  await refreshStats();
  await refreshTours();
  await refreshMemory().catch(() => {});
  maybeOnboard();
})();
