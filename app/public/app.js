const $ = (id) => document.getElementById(id);
const H = { 'x-mar-app': '1' };
const i18n = window.MARi18n;
const t = i18n.t;
const plural = (n, word) => i18n.plural(n, word);
let session = null, busy = false, mode = 'debutant', settings = null;
const newId = () => 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const fmt = (n) => Number(n || 0).toLocaleString(i18n.locale());

// Traduction de la page dès le chargement : chaque texte fixe passe par le dictionnaire (data-i18n).
i18n.applyStatic(document);

/** Texte réservé au mode expert : marqué data-expert, caché en mode débutant. */
function expertSpan(text) { const s = document.createElement('span'); s.dataset.expert = ''; s.textContent = text; return s; }

async function api(path, opts = {}) {
  const r = await fetch(path, { ...opts, headers: { ...H, ...(opts.headers || {}) } });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(i18n.messageOf(data, t('common.error', { status: r.status })));
  return data;
}
const putSettings = (patch) => api('/api/settings', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) });

// --- Mode débutant / expert ----------------------------------------------------------------------------------------
function applyMode(m) {
  mode = m === 'expert' ? 'expert' : 'debutant';
  document.body.dataset.mode = mode;
  $('mode').textContent = t(mode === 'expert' ? 'side.modeExpert' : 'side.modeBeginner');
}
$('mode').onclick = async () => {
  try { settings = await putSettings({ mode: mode === 'expert' ? 'debutant' : 'expert' }); applyMode(settings.mode); renderRag(); refreshProxy(); refreshStats(); }
  catch (e) { $('rag-note').textContent = e.message; }
};

// --- Réglages : langue ---------------------------------------------------------------------------------------------------
$('open-settings').onclick = () => {
  document.querySelectorAll('input[name="lang"]').forEach((r) => { r.checked = r.value === i18n.lang(); });
  $('settings-dlg').showModal();
};
$('close-settings').onclick = () => $('settings-dlg').close();
document.querySelectorAll('input[name="lang"]').forEach((r) => {
  r.onchange = () => { if (i18n.setLang(r.value)) location.reload(); }; // la page se recharge : tout est rendu dans la nouvelle langue
});

// --- Mémoire active (fenêtre) ----------------------------------------------------------------------------------------
const WINDOWS = [2000, 4000, 8000, 16000, 32000, 64000, 128000];
const MEM_ACTIVE = [['mem.buttonEco', 2000], ['mem.buttonBalanced', 4000], ['mem.buttonDeep', 16000], ['mem.buttonMax', 32000]];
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
    for (const [key, size] of MEM_ACTIVE) {
      const b = document.createElement('button'); b.className = 'mem-btn'; b.dataset.size = String(size);
      b.textContent = t(key) + ' ' + t('mem.words', { n: fmt(size) }); b.onclick = () => setWindow(size); host.append(b);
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
    $('engine-state').textContent = s.ollama ? t('engine.ready') + (s.regulated ? t('engine.regulated') : '') : t('engine.down');
  } catch (e) { $('engine-state').textContent = e.message; }
}
async function refreshModels() {
  const sel = $('model'), keep = sel.value; sel.textContent = '';
  const m = await api('/api/models');
  for (const x of m.engine) { const o = document.createElement('option'); o.value = o.textContent = x.name; sel.appendChild(o); }
  if (keep) sel.value = keep;
  if (!m.engine.length) { const o = document.createElement('option'); o.textContent = i18n.messageOf(m, t('models.noneSelect')); o.value = ''; sel.appendChild(o); }
  const list = $('model-list'); list.textContent = '';
  const add = (text, extra) => { const p = document.createElement('div'); p.textContent = text; if (extra) p.append(expertSpan(extra)); list.appendChild(p); };
  m.engine.forEach((x) => add(t('models.engine', { name: x.name })));
  m.uploaded.forEach((u) => add(t('models.uploaded', { file: u.file, size: (u.bytes / 2 ** 30).toFixed(2) }), ' · sha256 ' + u.sha256.slice(0, 12) + '…'));
  if (!m.engine.length && !m.uploaded.length) add(i18n.messageOf(m, t('models.none')));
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
  if (!r.verified) { setBadge('bad', t('badge.bad')); bubble('assistant', t('chat.altered'), null); return refreshSessions(); }
  r.messages.forEach((m) => bubble(m.role, m.content));
  setBadge('ok', r.head ? t('badge.ok') : t('badge.new'));
  $('chain').textContent = r.head ? t('chat.depth', { n: r.head.depth }) : '';
  refreshSessions();
}
$('new').onclick = () => { session = newId(); showTab('chat'); $('log').textContent = ''; setBadge('', t('badge.new')); $('chain').textContent = ''; refreshSessions(); $('input').focus(); };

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
    b.title = v === 'up' ? t('vote.up') : t('vote.down'); b.onclick = () => vote(tourId, v); row.append(b);
  }
  return row;
}
async function refreshStats() {
  const range = $('stats-range').value;
  try {
    const s = await api('/api/stats?range=' + range);
    const label = t({ today: 'range.labelToday', week: 'range.labelWeek', month: 'range.labelMonth', all: 'range.labelAll' }[range]);
    $('stats-headline').textContent = t('stats.headline', { label, words: fmt(s.savedWords), checks: plural(s.verifications.ok, 'check') });
    const without = s.comparison.withoutMemoryWords, withMem = s.comparison.withMemoryWords;
    $('bar-without').firstElementChild.style.width = without > 0 ? '100%' : '0%';
    $('bar-with').firstElementChild.style.width = without > 0 ? Math.round((withMem / without) * 100) + '%' : '0%';
    const pct = Math.round(s.comparison.savedRatio * 100);
    let text = t('stats.compare', { without: fmt(without), withMem: fmt(withMem), pct });
    if (s.feedback.positiveRatio !== null) text += t('stats.positive', { pct: Math.round(s.feedback.positiveRatio * 100) });
    if (s.incomplete > 0) text += t('stats.incomplete', { count: plural(s.incomplete, 'unmeasured') });
    $('stats-compare').textContent = text;
    $('stats-expert').textContent = t('stats.detail', { json: JSON.stringify(s.raw || {}) });
  } catch (e) { $('stats-compare').textContent = e.message; }
}
async function refreshTours() {
  const box = $('home-tours'); box.textContent = '';
  try {
    const { tours } = await api('/api/stats/tours?range=all&limit=8');
    if (!tours.length) { box.textContent = t('home.none'); return; }
    for (const tour of tours) {
      const row = document.createElement('div'); row.className = 'tour';
      const when = document.createElement('span'); when.textContent = new Date(tour.time).toLocaleString(i18n.locale(), { dateStyle: 'short', timeStyle: 'short' });
      const words = document.createElement('span'); words.textContent = tour.savedWords === null ? t('tour.unmeasured') : t('tour.saved', { words: fmt(tour.savedWords) });
      const checks = document.createElement('span'); checks.textContent = plural(tour.verifications.ok, 'check');
      row.append(when, words, checks, voteButtons(tour.id, tour.feedback));
      box.append(row);
    }
  } catch (e) { box.textContent = e.message; }
}

// --- Conversation ------------------------------------------------------------------------------------------------------
$('form').onsubmit = async (e) => {
  e.preventDefault(); if (busy) return;
  const text = $('input').value.trim(); const model = $('model').value;
  if (!text) return; if (!model) return bubble('assistant', t('chat.noModel'));
  if (!session) session = newId();
  busy = true; $('send').disabled = true; $('input').value = '';
  bubble('user', text); const wait = bubble('assistant', t('chat.thinking'));
  try {
    const reply = await api('/api/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify($('win-auto').checked ? { session, model, message: text, auto: true } : { session, model, message: text, windowSize: winSize() }) });
    wait.textContent = reply.text;
    const m = document.createElement('div'); m.className = 'meta';
    m.append((reply.saved ? t('chat.saved') : t('chat.notSaved')) + ' · ', voteButtons(reply.hash, null));
    m.append(expertSpan(t('chat.expertMeta', { depth: reply.depth, hash: reply.hash.slice(0, 12), ctx: reply.contextMessages, total: reply.totalMessages, tokens: reply.promptTokens ?? '?' })));
    wait.appendChild(m); setBadge(reply.saved ? 'ok' : 'bad', reply.saved ? t('badge.ok') : t('badge.unsaved'));
    $('chain').textContent = t('chat.depth', { n: reply.depth });
    refreshSessions(); refreshStats(); refreshTours();
  } catch (err) { wait.textContent = t('chat.failed', { msg: err.message }); wait.classList.add('err'); }
  finally { busy = false; $('send').disabled = false; $('input').focus(); }
};
$('input').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('form').requestSubmit(); } });

// --- Onglets ---------------------------------------------------------------------------------------------------------
function showTab(tab) {
  document.querySelector('main').dataset.tab = tab;
  document.querySelectorAll('#tabs button').forEach((x) => x.classList.toggle('on', x.dataset.tab === tab));
  $('tab-home').hidden = tab !== 'home'; $('tab-memory').hidden = tab !== 'memory'; $('tab-proxy').hidden = tab !== 'proxy'; $('tab-help').hidden = tab !== 'help';
  if (tab === 'home') { refreshStats(); refreshTours(); refreshMemory().catch(() => {}); }
  if (tab === 'memory') refreshMemory().catch(() => {});
  if (tab === 'proxy') refreshProxy();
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
  if (!sessions.length) { pill.className = 'pill'; pill.textContent = t('mem.pillNone'); return; }
  let bad = 0;
  for (const s of sessions) { const r = await api('/api/sessions/' + encodeURIComponent(s.id)).catch(() => ({ verified: false })); if (!r.verified) bad++; }
  pill.className = 'pill ' + (bad ? 'bad' : 'ok');
  pill.textContent = bad ? t('mem.pillBad') : t('mem.pillOk', { n: plural(sessions.length, 'conv') });
}
async function saveFile(blob, name, handle) {
  if (handle) { const w = await handle.createWritable(); await w.write(blob); await w.close(); return; }
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
$('mem-export').onclick = async () => {
  const msg = $('mem-export-msg'); msg.className = 'note'; msg.textContent = '';
  const all = $('mem-all').checked;
  if (!all && !session) { msg.textContent = t('memory.exportNeedSession'); return; }
  const name = 'assistant-' + new Date().toISOString().slice(0, 10) + '.mar'; let handle = null;
  if (window.showSaveFilePicker) { // fenêtre « Enregistrer sous… » du système (appelée en premier : elle exige un clic récent)
    try { handle = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: 'Fichier MAR', accept: { 'application/octet-stream': ['.mar'] } }] }); }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  try {
    const q = all ? 'all=1' : 'session=' + encodeURIComponent(session);
    const scan = await api('/api/memory/scan?' + q);
    if (all && !confirm(t('memory.exportFound', { sessions: plural(scan.sessions, 'conv'), messages: plural(scan.messages, 'msg') }))) return;
    let media = 0;
    if (scan.media > 0) media = confirm(t('memory.mediaFound', { media: plural(scan.media, scan.images === scan.media ? 'image' : 'media') })) ? 1 : 0;
    const r = await fetch('/api/memory/export?' + q + '&media=' + media, { headers: H });
    if (!r.ok) throw new Error(i18n.messageOf(await r.json().catch(() => ({})), t('common.error', { status: r.status })));
    await saveFile(await r.blob(), name, handle);
    msg.className = 'note'; msg.style.color = 'var(--ok)'; msg.textContent = t('memory.exportSaved', { sessions: plural(scan.sessions, 'conv'), messages: plural(scan.messages, 'msg') });
  } catch (e) { msg.style.color = 'var(--bad)'; msg.textContent = '✗ ' + e.message; }
};
async function importMar(file) {
  const box = $('mem-import-msg'); box.style.color = ''; box.textContent = t('memory.importChecking', { file: file.name });
  const post = async (conflict) => { const r = await fetch('/api/memory/import?onConflict=' + conflict, { method: 'POST', headers: { ...H, 'content-type': 'application/octet-stream' }, body: file }); return { status: r.status, data: await r.json().catch(() => ({})) }; };
  try {
    let r = await post('abort');
    if (r.status === 409 && r.data.conflict && confirm(t('memory.keepLocal'))) r = await post('keep');
    if (r.status !== 200) { box.style.color = 'var(--bad)'; box.textContent = '✗ ' + i18n.messageOf(r.data, t('memory.importRefused')); return; }
    const d = r.data; box.style.color = 'var(--ok)';
    box.textContent = t('memory.importOk', { imported: plural(d.imported, 'imported'), added: plural(d.messagesAdded, 'added') })
      + (d.kept ? t('memory.importKept', { kept: plural(d.kept, 'kept') }) : '')
      + (d.missingMedia ? t('memory.importMissing', { missing: plural(d.missingMedia, 'missing') }) : '');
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
  $(ids.state).innerHTML = '<span class="dot' + (p.active ? ' on' : '') + '"></span>' + (p.active ? t('px.active') : t('px.inactive'));
  $(ids.toggle).textContent = p.active ? t('px.stop') : t('px.start');
  $(ids.urlrow).hidden = !p.active; $(ids.url).textContent = p.url || '';
}
const PX = { state: 'px-state', toggle: 'px-toggle', urlrow: 'px-urlrow', url: 'px-url' };
const PX_HOME = { state: 'home-px-state', toggle: 'home-px-toggle', urlrow: 'home-px-urlrow', url: 'home-px-url' };
async function refreshProxy() {
  try {
    const p = await api('/api/proxy');
    paintProxy(p, PX); paintProxy(p, PX_HOME);
    $('px-info').textContent = p.active ? t('px.info') : '';
    $('px-info-expert').textContent = t('px.upstream', { upstream: p.upstream, key: p.keyConfigured ? t('px.keyRead') : '', window: p.windowSize });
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
  const text = $(from).textContent;
  try { await navigator.clipboard.writeText(text); } catch (e) { const r = document.createRange(); r.selectNodeContents($(from)); getSelection().removeAllRanges(); getSelection().addRange(r); document.execCommand('copy'); }
  btn.textContent = t('px.copied'); setTimeout(() => (btn.textContent = t('px.copy')), 1500);
}
$('px-copy').onclick = function () { copyUrl('px-url', this); };
$('home-px-copy').onclick = function () { copyUrl('home-px-url', this); };

// --- Paramètres de recherche (moteurs) ------------------------------------------------------------------------------------
/** Note affichée sous les moteurs : repli ou aucun moteur, tous deux traduits à partir des identifiants. */
function ragNoteText(s) {
  const st = s.ragState || {};
  if (st.fallback) return t('rag.fallback', { from: t('rag.' + st.fallback.from + '.label'), to: t('rag.' + st.fallback.to + '.label') });
  if (st.none) return t('rag.none');
  return '';
}
function renderRag() {
  const box = $('rag-options'); box.textContent = '';
  for (const o of settings.options) {
    const row = document.createElement('div'); row.className = 'row';
    const r = document.createElement('input'); r.type = 'radio'; r.name = 'rag'; r.value = o.id; r.checked = o.id === settings.rag;
    // Sémantique reste cliquable même non prêt : il ouvre sa configuration au lieu d'être grisé sans explication.
    r.disabled = !o.available && o.id !== 'intelligent';
    r.onchange = async () => {
      if (o.id === 'intelligent' && !o.available) { renderRag(); await openSemantic(); return; }
      try { settings = await putSettings({ rag: o.id }); $('rag-note').textContent = ragNoteText(settings); renderRag(); refreshSemantic(); }
      catch (e) { $('rag-note').textContent = e.message; r.checked = false; renderRag(); }
    };
    const label = document.createElement('label'); label.append(r, ' ' + t('rag.' + o.id + '.label') + ' — ' + t('rag.' + o.id + '.help'));
    row.append(label);
    if (!o.available) { const why = document.createElement('div'); why.className = 'note'; why.style.width = '100%'; why.textContent = t('rag.' + o.id + '.unavailable'); row.append(why); }
    if (o.id === 'intelligent' && o.semanticState && o.semanticState !== 'ready') {
      const st = document.createElement('div'); st.className = 'note'; st.style.width = '100%';
      st.textContent = t(SEM_STATE[o.semanticState] || SEM_STATE.error); row.append(st);
    }
    if (o.id === 'personnalise' && mode !== 'expert') {
      const link = document.createElement('a'); link.href = '#'; link.className = 'note'; link.textContent = t('rag.configureAdvanced');
      link.onclick = async (e) => { e.preventDefault(); try { settings = await putSettings({ mode: 'expert' }); applyMode('expert'); renderRag(); refreshProxy(); } catch (err) { $('rag-note').textContent = err.message; } };
      row.append(link);
    }
    if (o.engine) row.append(expertSpan(t('rag.expertEngine', { engine: o.engine, note: o.id ? ' — ' + t('rag.' + o.id + '.expert') : '' })));
    box.append(row);
  }
  $('rag-note').textContent = ragNoteText(settings);
  const err = settings.ragErrorKind ? i18n.messageOf({ kind: settings.ragErrorKind, params: { dir: ' (' + settings.ragErrorDir + ')' } }, settings.ragError || '') : '';
  $('rag-expert').textContent = t('rag.used', { engine: settings.engine }) + (err ? ' · ' + err : '');
}

// --- Modèles ---------------------------------------------------------------------------------------------------------------
$('open-models').onclick = () => { $('models-dlg').showModal(); refreshModels(); };
$('close-models').onclick = () => $('models-dlg').close();
$('upload').onclick = () => {
  const f = $('file').files[0]; const msg = $('up-msg'); msg.className = 'note';
  if (!f) { msg.textContent = t('models.pickFile'); return; }
  const q = new URLSearchParams({ name: f.name }); const exp = $('expected').value.trim(); if (exp) q.set('sha256', exp);
  const xhr = new XMLHttpRequest(); xhr.open('POST', '/api/models/upload?' + q); xhr.setRequestHeader('x-mar-app', '1');
  const prog = $('prog'); prog.hidden = false; prog.value = 0; $('upload').disabled = true;
  xhr.upload.onprogress = (ev) => { if (ev.lengthComputable) { prog.max = ev.total; prog.value = ev.loaded; msg.textContent = (ev.loaded / 2 ** 30).toFixed(2) + ' / ' + (ev.total / 2 ** 30).toFixed(2) + ' Go'; } };
  xhr.onload = async () => {
    $('upload').disabled = false; const d = JSON.parse(xhr.responseText || '{}');
    if (xhr.status !== 201) { msg.className = 'err'; msg.textContent = t('models.refused', { msg: i18n.messageOf(d, String(xhr.status)) }); return; }
    msg.textContent = t('models.received');
    try { const r = await api('/api/models/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ file: d.file }) }); msg.textContent = t('models.ready', { model: r.model }); await refreshModels(); }
    catch (err) { msg.className = 'err'; msg.textContent = t('models.keptButRefused', { msg: err.message }); }
  };
  xhr.onerror = () => { $('upload').disabled = false; msg.className = 'err'; msg.textContent = t('models.connectionLost'); };
  xhr.send(f);
};

// --- Journal détaillé (expert) -------------------------------------------------------------------------------------------
$('mem-turns').onclick = async () => {
  const box = $('mem-turns-list'); box.replaceChildren();
  if (!session) { box.textContent = t('memory.turnsOpenFirst'); return; }
  try {
    const r = await api('/api/memory/turns?session=' + encodeURIComponent(session));
    const head = document.createElement('div'); head.className = 'note'; head.style.color = r.ok ? 'var(--ok)' : 'var(--bad)';
    head.textContent = r.ok ? t('memory.turnsOk', { n: plural(r.turns.length, 'turn') }) : t('memory.turnsBad', { error: i18n.messageOf(r, '') }); box.append(head);
    for (const turn of r.turns) {
      const d = document.createElement('details'); d.style.margin = '8px 0';
      const sm = document.createElement('summary'); sm.textContent = '#' + turn.seq + ' · ' + (turn.model || t('memory.noModel')) + ' · ' + turn.question.slice(0, 70); d.append(sm);
      const mk = (label, text) => { const p = document.createElement('pre'); p.style.whiteSpace = 'pre-wrap'; p.textContent = label + '\n' + text; d.append(p); };
      mk(t('memory.inputSent', { window: turn.windowSize }), turn.sent.map((m) => '[' + m.role + '] ' + m.content).join('\n\n'));
      mk(t('memory.answer'), turn.answer);
      mk(t('memory.verification'), t('memory.checkpointLine', { cp: turn.checkpoint || t('memory.checkpointNotSealed'), input: turn.inputHash, output: turn.outputHash }));
      box.append(d);
    }
  } catch (e) { box.textContent = '✗ ' + e.message; }
};
$('mem-audit').onclick = async () => {
  const msg = $('mem-audit-msg'); msg.style.color = ''; msg.textContent = t('memory.auditGenerating');
  try {
    const r = await api('/api/memory/audit', { method: 'POST' });
    msg.style.color = r.ok ? 'var(--ok)' : 'var(--bad)';
    msg.textContent = r.ok ? t('memory.auditOk', { turns: plural(r.turns, 'turn'), journaled: r.journaled, dir: r.auditDir }) : '✗ ' + i18n.messageOf(r, '');
    $('mem-audit-dl').hidden = !r.ok;
  } catch (e) { msg.style.color = 'var(--bad)'; msg.textContent = '✗ ' + e.message; }
};

// --- Premier lancement : trois écrans, mémorisés ---------------------------------------------------------------------
const ONB = [
  ['onb.title1', 'onb.text1'],
  ['onb.title2', 'onb.text2'],
  ['onb.title3', 'onb.text3'],
];
let onbStep = 0;
function showOnb(i) {
  onbStep = i;
  $('onb-title').textContent = t(ONB[i][0]); $('onb-text').textContent = t(ONB[i][1]);
  $('onb-step').textContent = (i + 1) + ' / ' + ONB.length;
  $('onb-prev').disabled = i === 0; $('onb-next').textContent = t(i === ONB.length - 1 ? 'onb.start' : 'onb.next');
}
function finishOnb() { try { localStorage.setItem('mar-onboarded', '1'); } catch (e) { /* stockage indisponible : l'écran reviendra */ } $('onb').close(); }
$('onb-prev').onclick = () => showOnb(Math.max(0, onbStep - 1));
$('onb-next').onclick = () => (onbStep === ONB.length - 1 ? finishOnb() : showOnb(onbStep + 1));
function maybeOnboard() {
  let seen = false; try { seen = localStorage.getItem('mar-onboarded') === '1'; } catch (e) { seen = false; }
  if (!seen) { showOnb(0); $('onb').showModal(); }
}

// --- Recherche sémantique (Ollama) : configuration, test, indexation --------------------------------------------------
const SEM_MODELS = ['nomic-embed-text', 'mxbai-embed-large', 'all-minilm'];
// Clés écrites en entier : chacune est vérifiable dans les deux langues.
const SEM_STATE = {
  'ready': 'rag.semantic.state.ready',
  'not-configured': 'rag.semantic.state.not-configured',
  'unreachable': 'rag.semantic.state.unreachable',
  'model-missing': 'rag.semantic.state.model-missing',
  'model-changed': 'rag.semantic.state.model-changed',
  'local-missing': 'rag.semantic.state.local-missing',
  'engine-missing': 'rag.semantic.state.engine-missing',
  'error': 'rag.semantic.state.error',
};
const SEM_JSON = { 'content-type': 'application/json' };
let semPollTimer = null;
const semMsg = (text) => { $('sem-msg').textContent = text; };
const semFail = (e) => semMsg(e.message || String(e));
/** Texte d'une erreur du serveur (objet { code, error, params }) ou texte brut. */
const errText = (x) => (typeof x === 'string' ? x : x ? i18n.messageOf(x, x.error) : '');

function renderSemModels(preset) {
  const box = $('sem-models'); box.textContent = '';
  for (const m of SEM_MODELS) {
    const r = document.createElement('input'); r.type = 'radio'; r.name = 'semmodel'; r.value = m; r.checked = m === preset;
    const l = document.createElement('label'); l.append(r, ' ' + m + '  ');
    box.append(l);
  }
}
function semModel() {
  const custom = $('sem-model').value.trim();
  if (custom) return custom;
  const r = document.querySelector('input[name=semmodel]:checked');
  return r ? r.value : '';
}
function showSemIndex(st) {
  $('sem-index').hidden = !st.configured;
  $('sem-index-go').hidden = Boolean(st.invalid);
  $('sem-reindex').hidden = !st.invalid;
  $('sem-stats').textContent = st.configured
    ? t('rag.semantic.indexed.stats', { count: i18n.plural(st.indexed || 0, 'passage'), model: st.model || '' }) + (st.invalid ? ' · ' + t('rag.semantic.invalid.modelChanged') : '')
    : '';
}
/** Une ligne d'état sous la carte RAG et dans le dialogue : prêt, ou la raison claire de l'indisponibilité. */
function renderSemStatus(st) {
  const state = st.configured ? (st.available ? 'ready' : (st.state || 'error')) : 'not-configured';
  const stats = st.configured && st.indexed ? ' · ' + t('rag.semantic.indexed.stats', { count: i18n.plural(st.indexed, 'passage'), model: st.model || '' }) : '';
  $('sem-status').textContent = t(SEM_STATE[state] || SEM_STATE.error) + stats;
}
async function refreshSemantic() {
  try { renderSemStatus(await api('/api/rag/embeddings/status')); }
  catch (e) { $('sem-status').textContent = e.message; }
}
async function openSemantic() {
  let st;
  try { st = await api('/api/rag/embeddings/status'); } catch (e) { $('rag-note').textContent = e.message; return; }
  // Moteur : celui qui est activé, sinon le modèle local (recommandé). Les champs Ollama ne concernent qu'Ollama.
  setSemBackend(st.backend === 'ollama' ? 'ollama' : 'onnx');
  $('sem-url').value = st.url || st.defaultUrl || '';
  const olModel = st.backend === 'ollama' ? st.model : null;
  const preset = SEM_MODELS.includes(olModel) ? olModel : (olModel ? '' : SEM_MODELS[0]);
  renderSemModels(preset);
  $('sem-model').value = olModel && !SEM_MODELS.includes(olModel) ? olModel : '';
  $('sem-mode').value = st.mode === 'semantic' ? 'semantic' : 'hybrid';
  semMsg(errText(st.error));
  showSemIndex(st);
  renderSemStatus(st);
  $('semantic-dlg').showModal();
  if (st.progress && st.progress.running) watchSemIndex();
}
/** Moteur choisi dans le dialogue. Le modèle local est proposé par défaut. */
const semBackend = () => (document.querySelector('input[name=backend]:checked') || { value: 'onnx' }).value;
function setSemBackend(b) {
  const r = document.querySelector(`input[name=backend][value="${b}"]`);
  if (r) r.checked = true;
  $('sem-ollama').hidden = b !== 'ollama';
}
document.querySelectorAll('input[name=backend]').forEach((r) => { r.onchange = () => setSemBackend(r.value); });
const semConfigBody = (extra) => JSON.stringify(semBackend() === 'ollama'
  ? { backend: 'ollama', url: $('sem-url').value.trim(), model: semModel(), ...extra }
  : { backend: 'onnx', ...extra });

$('open-semantic').onclick = openSemantic;
$('sem-close').onclick = () => { clearTimeout(semPollTimer); $('semantic-dlg').close(); };
$('sem-test').onclick = async () => {
  try {
    await api('/api/rag/embeddings/config', { method: 'POST', headers: SEM_JSON, body: semConfigBody({ dryRun: true }) });
    semMsg(t('rag.semantic.test.ok'));
  } catch (e) { semMsg(t('rag.semantic.test.fail', { error: e.message })); }
};
$('sem-save').onclick = async () => {
  try {
    const r = await api('/api/rag/embeddings/config', { method: 'POST', headers: SEM_JSON, body: semConfigBody({}) });
    settings = await putSettings({ rag: 'intelligent' });
    renderRag();
    renderSemStatus(r.status);
    showSemIndex(r.status);
    semMsg(t('rag.semantic.saved'));
  } catch (e) { semFail(e); }
};
async function watchSemIndex() {
  clearTimeout(semPollTimer);
  try {
    const st = await api('/api/rag/embeddings/status');
    const p = st.progress;
    $('sem-prog').hidden = !p.running;
    $('sem-prog').max = Math.max(1, p.total);
    $('sem-prog').value = p.done;
    if (p.running) {
      semMsg(t('rag.semantic.indexing', { done: p.done, total: p.total }));
      semPollTimer = setTimeout(watchSemIndex, 1000);
      return;
    }
    $('sem-index-go').disabled = false;
    semMsg(errText(st.lastIndexError));
    renderSemStatus(st);
    showSemIndex(st);
  } catch (e) { semFail(e); }
}
async function startSemIndex() {
  try {
    await api('/api/rag/embeddings/index', { method: 'POST', headers: SEM_JSON, body: '{}' });
    $('sem-index-go').disabled = true;
    watchSemIndex();
  } catch (e) { semFail(e); }
}
$('sem-index-go').onclick = startSemIndex;
$('sem-reindex').onclick = async () => {
  try {
    await api('/api/rag/embeddings/clear', { method: 'POST', headers: SEM_JSON, body: '{}' });
    await startSemIndex();
  } catch (e) { semFail(e); }
};
$('sem-mode').onchange = async () => {
  try {
    await api('/api/rag/embeddings/mode', { method: 'POST', headers: SEM_JSON, body: JSON.stringify({ mode: $('sem-mode').value }) });
    settings = await api('/api/settings');
    renderRag();
    const st = await api('/api/rag/embeddings/status');
    renderSemStatus(st);
    showSemIndex(st);
  } catch (e) { semFail(e); }
};

// --- Démarrage -------------------------------------------------------------------------------------------------------------
(async () => {
  buildMemActive();
  try { settings = await api('/api/settings'); applyMode(settings.mode); renderRag(); refreshSemantic(); } catch (e) { $('rag-note').textContent = e.message; applyMode('debutant'); }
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
