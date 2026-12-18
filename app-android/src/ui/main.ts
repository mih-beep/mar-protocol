/**
 * Interface : un écran d'accueil, quatre panneaux, un journal du moteur (tous modes) et un diagnostic (mode expert).
 * DOM construit en TypeScript (pas de framework), texte inséré par `textContent` (jamais d'HTML issu de données).
 * Toute la logique est dans ../logic et testée sans Android.
 */
import { MockBackend } from '../backend/mock.js';
import { NodeMobileBackend, nodejsChannel, startNodejs, type NodejsPluginLike } from '../backend/nodemobile.js';
import type { MARBackend } from '../backend/types.js';
import { memoryBadge, type Badge } from '../logic/badge.js';
import { Controller } from '../logic/controller.js';
import { Journal, captureJsErrors, isExpert, setExpert, type EventTargetLike } from '../logic/journal.js';
import { SEMANTIC_INFO, indexSummary, progressLabel, ragOptions, type RuntimeCapabilities } from '../logic/rag.js';
import { WINDOW_PRESETS, proxyUrl, type RagMode } from '../logic/settings.js';
import { exportValise, importValise } from '../logic/valise.js';
import { h } from './dom.js';
import { diagnosticView, engineErrorView, journalView } from './diagnostics.js';

/** Clés à masquer dans le journal : la clé d'API réglée par l'utilisateur, lue à chaque écriture. */
let liveSecrets: () => string[] = () => [];
/** Journal de la session, créé avant tout le reste pour garder le début du démarrage. */
const journal = new Journal({ secrets: () => liveSecrets() });
if (typeof window !== 'undefined') captureJsErrors(window as unknown as EventTargetLike, journal);

interface CapacitorLike { isNativePlatform?: () => boolean; getPlatform?: () => string; Plugins?: Record<string, unknown> }

/**
 * Dans l'app Android : le moteur réel (Node embarqué). Aucun repli sur le moteur factice : si le moteur ne démarre pas, l'erreur est affichée.
 * Dans un navigateur (aperçu) : le moteur factice.
 */
async function pickBackend(): Promise<MARBackend> {
  // Pas d'import de paquet ici : l'interface est servie en modules ES sans bundler (CSP script-src 'self').
  // Capacitor expose ses plugins sur window.Capacitor.Plugins, à partir du fichier généré par cap sync.
  const cap = (window as unknown as { Capacitor?: CapacitorLike }).Capacitor;
  if (!cap?.isNativePlatform?.()) {
    journal.add('info', "aperçu dans un navigateur : moteur factice (l'APK utilise le vrai moteur)");
    return new MockBackend({ nodeVersion: 'aperçu', sqliteFts: true, embeddings: false });
  }
  const plugin = cap.Plugins?.Nodejs as (NodejsPluginLike & { version?: unknown }) | undefined;
  journal.setEngine({
    platform: cap.getPlatform?.(),
    pluginPresent: plugin !== undefined,
    pluginVersion: typeof plugin?.version === 'string' ? plugin.version : undefined,
  });
  if (!plugin) {
    journal.add('error', "plugin Nodejs absent de l'APK");
    throw new Error("plugin Nodejs absent de l'APK (vérifiez capacitor.config.json et cap sync)");
  }
  const backend = new NodeMobileBackend(nodejsChannel(plugin, journal));
  await startNodejs(plugin, { journal });
  return backend;
}

/** Le moteur ne démarre pas : carte d'erreur, avec accès au journal et copie de l'erreur. */
function showEngineError(root: HTMLElement, error: unknown): void {
  const message = error instanceof Error ? error.message : String((error as { message?: unknown } | null)?.message ?? error);
  const card = engineErrorView(message, journal, () => {
    root.replaceChildren(h('h1', {}, 'MAR'), journalView(journal, () => showEngineError(root, error)));
  });
  root.replaceChildren(h('h1', {}, 'MAR'), card);
}

export async function mount(root: HTMLElement): Promise<void> {
  let backend: MARBackend;
  try {
    backend = await pickBackend();
  } catch (e) {
    showEngineError(root, e);
    return;
  }
  const ctl = new Controller(backend, localStorage);
  liveSecrets = () => [ctl.settings.apiKey];
  const caps: RuntimeCapabilities | null = await backend.capabilities().catch(() => null);
  const s = () => ctl.settings;

  // --- barre du haut : journal (tous modes), diagnostic (mode expert) ---
  const journalBtn = h('button', {}, 'Journal');
  const diagBtn = h('button', {}, 'Diagnostic');
  diagBtn.hidden = !isExpert(localStorage);
  const top = h('header', { class: 'top' }, h('h1', {}, 'MAR'), journalBtn, diagBtn);

  // --- accueil / configuration ---
  const upstream = h('input', { type: 'url', value: s().upstreamUrl, autocomplete: 'off' });
  const model = h('input', { type: 'text', value: s().model, placeholder: 'ex. llama3.2' });
  const key = h('input', { type: 'password', value: s().apiKey, autocomplete: 'off', placeholder: 'clé API (service cloud seulement)' });
  const save = () => ctl.configure({ upstreamUrl: upstream.value, model: model.value, apiKey: key.value });
  for (const i of [upstream, model, key]) i.addEventListener('change', save);
  const expert = h('input', { type: 'checkbox', checked: isExpert(localStorage) });
  expert.addEventListener('change', () => { setExpert(localStorage, expert.checked); diagBtn.hidden = !expert.checked; });
  const home = h('section', {}, h('h2', {}, 'Configuration'),
    h('p', { class: 'note' }, "Tout reste sur ce téléphone : mémoire, fichier .mar, recherche, proxy. Aucun compte, aucune télémétrie, aucun serveur central."),
    h('label', {}, 'API cible (votre moteur local, ou un service cloud en https)', upstream), h('label', {}, 'Modèle', model), h('label', {}, 'Clé API', key),
    h('label', { class: 'row' }, expert, 'Mode expert : affiche le diagnostic moteur (utile pour un signalement)'));

  // --- panneau 1 : proxy ---
  const dot = h('span', { class: 'dot' }); const state = h('span', {}); const urlBox = h('code', {}, proxyUrl(s().port)); const err = h('p', { class: 'err' });
  const toggle = h('input', { type: 'checkbox', checked: s().proxyOn });
  const copy = h('button', {}, 'Copier');
  copy.addEventListener('click', () => void navigator.clipboard?.writeText(proxyUrl(s().port)));
  const paintProxy = () => { const r = ctl.status.running; dot.className = 'dot ' + (r ? 'on' : 'off'); state.textContent = r ? 'Actif' : 'Inactif'; toggle.checked = r; err.textContent = ctl.status.error ?? ''; urlBox.textContent = proxyUrl(s().port); };
  toggle.addEventListener('change', async () => { toggle.disabled = true; await ctl.setProxy(toggle.checked); toggle.disabled = false; paintProxy(); });
  const p1 = h('section', {}, h('h2', {}, '1 · Proxy'), h('label', { class: 'row' }, toggle, dot, state), h('div', { class: 'row' }, urlBox, copy),
    h('p', { class: 'note' }, "Dans Chatbox, Layla, PocketPal… choisissez « OpenAI compatible » et collez cette adresse : aucune autre modification."), err);

  // --- panneau 2 : fenêtre ---
  const slider = h('input', { type: 'range', min: '0', max: String(WINDOW_PRESETS.length - 1), step: '1', value: String(s().windowIndex) });
  const winLabel = h('b', {}); const auto = h('input', { type: 'checkbox', checked: s().autoWindow }); const kv = h('input', { type: 'checkbox', checked: s().kvAccel });
  const paintWin = () => { winLabel.textContent = WINDOW_PRESETS[s().windowIndex].label; slider.value = String(s().windowIndex); auto.checked = s().autoWindow; };
  slider.addEventListener('input', () => { ctl.setWindow(Number(slider.value)); paintWin(); });
  auto.addEventListener('change', () => { ctl.setAuto(auto.checked); paintWin(); });
  kv.addEventListener('change', () => ctl.setKvAccel(kv.checked));
  const p2 = h('section', {}, h('h2', {}, '2 · Fenêtre'), h('div', { class: 'row' }, slider, winLabel),
    h('label', { class: 'row' }, auto, "Mode Auto-Intelligent (propose la fenêtre selon la tâche ; le curseur reprend la main dès qu'on le touche)"),
    h('label', { class: 'row' }, kv, 'Accélération KV Cache (sans effet tant que le moteur local n\'expose pas son cache : voir README-android)'),
    h('p', { class: 'note' }, 'Une fenêtre plus petite est plus rapide et plus légère ; une plus grande lit plus de texte d\'un coup. MAR garde le reste sur le disque.'));

  // --- panneau 3 : RAG ---
  // Indexation du modèle embarqué : visible seulement quand le mode Sémantique est disponible ET choisi.
  // Optionnelle : la recherche indexe aussi à la volée les messages qui manquent ; le bouton les calcule d'avance.
  const indexBox = h('div', {});
  const indexBtn = h('button', {}, 'Indexer');
  const bar = h('progress', { max: '1', value: '0' });
  const barLabel = h('small', { class: 'note' });
  const statsLine = h('p', { class: 'note' });
  const paintStats = async () => {
    try { statsLine.textContent = indexSummary(await backend.ragStatus()); } catch (e) { statsLine.textContent = (e as Error).message; }
  };
  indexBtn.addEventListener('click', async () => {
    indexBtn.disabled = true; bar.max = 1; bar.value = 0; barLabel.textContent = 'Indexation en cours…';
    try {
      const r = await backend.ragIndex((p) => { bar.max = Math.max(p.total, 1); bar.value = p.done; barLabel.textContent = progressLabel(p); });
      barLabel.textContent = `Terminé : ${r.indexed} passage(s) ajouté(s)${r.errors ? `, ${r.errors} erreur(s)` : ''}.`;
    } catch (e) {
      barLabel.textContent = `Indexation impossible : ${(e as Error).message}`;
    } finally {
      indexBtn.disabled = false;
      await paintStats();
    }
  });
  indexBox.append(h('p', { class: 'note' }, SEMANTIC_INFO), h('div', { class: 'row' }, indexBtn, bar), barLabel, statsLine);
  const refreshIndex = () => {
    const on = s().rag === 'semantic' && caps?.embeddings === true;
    indexBox.hidden = !on;
    if (on) void paintStats();
  };

  const ragBox = h('div', {});
  const paintRag = () => {
    ragBox.replaceChildren(...ragOptions(caps).map((o) => {
      const r = h('input', { type: 'radio', name: 'rag', value: o.mode, checked: s().rag === o.mode, disabled: !o.enabled });
      r.addEventListener('change', () => { ctl.setRag(o.mode as RagMode); paintRag(); });
      return h('label', { class: 'row' }, r, o.label, ...(o.reason ? [h('small', { class: 'note' }, ` — ${o.reason}`)] : []));
    }));
    refreshIndex();
  };
  const entity = h('input', { type: 'text', value: s().npcEntityId, placeholder: 'identifiant de l\'entité (jeu)' });
  entity.addEventListener('change', () => ctl.configure({ npcEntityId: entity.value }));
  const p3 = h('section', {}, h('h2', {}, '3 · Recherche (RAG)'), ragBox, indexBox, entity);

  // --- panneau 4 : valise ---
  const badge = h('span', { class: 'badge gray' }, 'Aucun fichier'); const detail = h('p', { class: 'note' });
  const paintBadge = (b: Badge) => { badge.className = 'badge ' + b.color; badge.textContent = b.label; detail.textContent = b.detail; };
  paintBadge(memoryBadge(null));
  const file = h('input', { type: 'file', accept: '.mar', hidden: true });
  const imp = h('button', {}, 'Importer'); const exp = h('button', { class: 'primary' }, 'Exporter');
  imp.addEventListener('click', () => file.click());
  file.addEventListener('change', async () => {
    const f = file.files?.[0]; if (!f) return;
    const r = await importValise(backend, new Uint8Array(await f.arrayBuffer())); paintBadge(r.badge);
    if (r.imported) detail.textContent += ` Importé : ${r.imported.messagesAdded} message(s) ajouté(s).`;
    file.value = '';
  });
  exp.addEventListener('click', async () => {
    const r = await exportValise(backend); paintBadge(r.badge);
    if (r.bytes) { const a = h('a', { href: URL.createObjectURL(new Blob([r.bytes as BlobPart])), download: `memoire-${new Date().toISOString().slice(0, 10)}.mar` }); a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 10_000); }
  });
  const p4 = h('section', {}, h('h2', {}, '4 · Valise .mar'), h('div', { class: 'row' }, imp, exp, badge), detail, file);

  // --- navigation : l'accueil, le journal, le diagnostic ; les panneaux gardent leur état ---
  const mainNodes = [home, p1, p2, p3, p4];
  const showMain = () => root.replaceChildren(top, ...mainNodes);
  journalBtn.addEventListener('click', () => root.replaceChildren(top, journalView(journal, showMain)));
  diagBtn.addEventListener('click', () => root.replaceChildren(top, diagnosticView(journal, showMain)));
  showMain();
  await ctl.refresh(); paintProxy(); paintWin(); paintRag();
}

if (typeof document !== 'undefined') void mount(document.getElementById('app')!);
