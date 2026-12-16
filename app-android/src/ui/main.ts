/**
 * Interface : un écran d'accueil et quatre panneaux. DOM construit en TypeScript (pas de framework), texte inséré par `textContent`
 * (jamais d'HTML issu de données). Toute la logique est dans ../logic et testée sans Android.
 */
import { MockBackend } from '../backend/mock.js';
import { NodeMobileBackend, type NodeChannel } from '../backend/nodemobile.js';
import type { MARBackend } from '../backend/types.js';
import { memoryBadge, type Badge } from '../logic/badge.js';
import { Controller } from '../logic/controller.js';
import { ragOptions, type RuntimeCapabilities } from '../logic/rag.js';
import { WINDOW_PRESETS, proxyUrl, type RagMode } from '../logic/settings.js';
import { exportValise, importValise } from '../logic/valise.js';

type Child = Node | string;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<Record<string, string | boolean>> = {}, ...kids: Child[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) { if (typeof v === 'boolean') (e as unknown as Record<string, unknown>)[k] = v; else e.setAttribute(k, v as string); }
  e.append(...kids);
  return e;
}

/** Le moteur réel (Node embarqué) dans l'app Android ; un moteur factice dans un navigateur (aperçu, `?mock=1`). */
function pickBackend(): MARBackend {
  const cap = (window as unknown as { Capacitor?: { isNativePlatform?: () => boolean; Plugins?: Record<string, any> } }).Capacitor;
  const plugin = cap?.Plugins?.CapacitorNodeJS;
  if (cap?.isNativePlatform?.() && plugin) {
    const ch: NodeChannel = { send: (event, payload) => plugin.send({ eventName: event, args: [payload] }), on: (event, l) => { plugin.addListener(event, (e: { args: unknown[] }) => l(e.args[0])); } };
    void plugin.start?.();
    return new NodeMobileBackend(ch);
  }
  return new MockBackend({ nodeVersion: 'aperçu', sqliteFts: true, embeddings: false });
}

export async function mount(root: HTMLElement): Promise<void> {
  const backend = pickBackend();
  const ctl = new Controller(backend, localStorage);
  const caps: RuntimeCapabilities | null = await backend.capabilities().catch(() => null);
  const s = () => ctl.settings;

  // --- accueil / configuration ---
  const upstream = h('input', { type: 'url', value: s().upstreamUrl, autocomplete: 'off' });
  const model = h('input', { type: 'text', value: s().model, placeholder: 'ex. llama3.2' });
  const key = h('input', { type: 'password', value: s().apiKey, autocomplete: 'off', placeholder: 'clé API (service cloud seulement)' });
  const save = () => ctl.configure({ upstreamUrl: upstream.value, model: model.value, apiKey: key.value });
  for (const i of [upstream, model, key]) i.addEventListener('change', save);
  const home = h('section', {}, h('h2', {}, 'Configuration'),
    h('p', { class: 'note' }, "Tout reste sur ce téléphone : mémoire, fichier .mar, recherche, proxy. Aucun compte, aucune télémétrie, aucun serveur central."),
    h('label', {}, 'API cible (votre moteur local, ou un service cloud en https)', upstream), h('label', {}, 'Modèle', model), h('label', {}, 'Clé API', key));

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
  const ragBox = h('div', {});
  const paintRag = () => {
    ragBox.replaceChildren(...ragOptions(caps).map((o) => {
      const r = h('input', { type: 'radio', name: 'rag', value: o.mode, checked: s().rag === o.mode, disabled: !o.enabled });
      r.addEventListener('change', () => { ctl.setRag(o.mode as RagMode); paintRag(); });
      return h('label', { class: 'row' }, r, o.label, ...(o.reason ? [h('small', { class: 'note' }, ` — ${o.reason}`)] : []));
    }));
  };
  const entity = h('input', { type: 'text', value: s().npcEntityId, placeholder: 'identifiant de l\'entité (jeu)' });
  entity.addEventListener('change', () => ctl.configure({ npcEntityId: entity.value }));
  const p3 = h('section', {}, h('h2', {}, '3 · Recherche (RAG)'), ragBox, entity);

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

  root.replaceChildren(h('h1', {}, 'MAR'), home, p1, p2, p3, p4);
  await ctl.refresh(); paintProxy(); paintWin(); paintRag();
}

if (typeof document !== 'undefined') void mount(document.getElementById('app')!);
