/**
 * Réglages de l'app et leur traduction en configuration du proxy. Logique pure (aucune dépendance), testée hors Android.
 * Aucune donnée ne quitte le téléphone : les réglages vivent dans le stockage local de l'application.
 */
export type RagMode = 'light' | 'semantic' | 'npc';

export interface WindowPreset { id: 'eco' | 'balanced' | 'deep' | 'max'; label: string; tokens: number }
/** Les quatre crans du curseur. */
export const WINDOW_PRESETS: readonly WindowPreset[] = [
  { id: 'eco', label: 'Éco 2k', tokens: 2000 },
  { id: 'balanced', label: 'Équilibré 4k', tokens: 4000 },
  { id: 'deep', label: 'Profond 16k', tokens: 16000 },
  { id: 'max', label: 'Max 32k', tokens: 32000 }
];

export interface AppSettings {
  version: 1;
  /** Interrupteur du proxy (état voulu). */
  proxyOn: boolean;
  port: number;
  /** Cran du curseur (index dans WINDOW_PRESETS). */
  windowIndex: number;
  /** Mode Auto-Intelligent : le proxy PROPOSE la fenêtre ; toucher au curseur le désactive. */
  autoWindow: boolean;
  /** Accélération KV Cache : sans effet tant que le moteur local n'expose pas son cache (voir README-android). */
  kvAccel: boolean;
  rag: RagMode;
  /** Mode Jeu-PNJ : identifiant de l'entité (le jeu choisit, MAR scelle). */
  npcEntityId: string;
  /** API cible. Un moteur local (llama-server, Layla…) ou un service cloud. */
  upstreamUrl: string;
  /** Nom du modèle affiché (informationnel). */
  model: string;
  /** Clé de l'API cible : saisie seulement pour un service cloud ; jamais journalisée ni exportée. */
  apiKey: string;
}

export const DEFAULT_PORT = 8080;
export const DEFAULT_SETTINGS: AppSettings = { version: 1, proxyOn: false, port: DEFAULT_PORT, windowIndex: 1, autoWindow: false, kvAccel: false, rag: 'light', npcEntityId: '', upstreamUrl: 'http://127.0.0.1:8081/v1', model: '', apiKey: '' };

/** Adresse à donner aux clients (Chatbox, Layla, PocketPal…) : toujours la boucle locale. */
export const proxyUrl = (port: number): string => `http://127.0.0.1:${port}/v1`;

const isPort = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 1024 && (n as number) <= 65535;

/** Relit des réglages enregistrés : toute valeur invalide retombe sur le défaut, rien ne lève. */
export function normalizeSettings(raw: unknown): AppSettings {
  const o = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const d = DEFAULT_SETTINGS;
  const str = (v: unknown, def: string, max: number): string => (typeof v === 'string' && v.length <= max ? v : def);
  const url = (v: unknown, def: string): string => { try { const u = new URL(String(v)); return u.protocol === 'http:' || u.protocol === 'https:' ? String(v) : def; } catch { return def; } };
  return {
    version: 1,
    proxyOn: o.proxyOn === true,
    port: isPort(o.port) ? o.port : d.port,
    windowIndex: Number.isInteger(o.windowIndex) && (o.windowIndex as number) >= 0 && (o.windowIndex as number) < WINDOW_PRESETS.length ? (o.windowIndex as number) : d.windowIndex,
    autoWindow: o.autoWindow === true,
    kvAccel: o.kvAccel === true,
    rag: o.rag === 'semantic' || o.rag === 'npc' || o.rag === 'light' ? o.rag : d.rag,
    npcEntityId: /^[A-Za-z0-9_-]{0,64}$/.test(String(o.npcEntityId ?? '')) ? String(o.npcEntityId ?? '') : '',
    upstreamUrl: url(o.upstreamUrl, d.upstreamUrl),
    model: str(o.model, d.model, 200),
    apiKey: str(o.apiKey, d.apiKey, 500)
  };
}

/** Le curseur reprend toujours la main : le toucher coupe le mode auto. */
export function setWindowIndex(s: AppSettings, index: number): AppSettings {
  return normalizeSettings({ ...s, windowIndex: index, autoWindow: false });
}
export const windowTokens = (s: AppSettings): number => WINDOW_PRESETS[s.windowIndex].tokens;

/** Message d'erreur si les réglages ne permettent pas de démarrer le proxy, sinon null. */
export function startProblem(s: AppSettings): string | null {
  if (!isPort(s.port)) return 'port invalide (1024 à 65535)';
  if (s.upstreamUrl === '') return "adresse de l'API cible manquante";
  if (s.rag === 'npc' && s.npcEntityId === '') return "mode Jeu-PNJ : renseignez l'identifiant de l'entité";
  try {
    const u = new URL(s.upstreamUrl); const local = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname);
    if (!local && u.protocol !== 'https:') return "une API distante doit utiliser https (votre clé et vos messages circuleraient en clair)";
    if (!local && s.apiKey === '') return "API distante : saisissez la clé de l'API";
  } catch { return "adresse de l'API cible invalide"; }
  return null;
}

/** Configuration transmise au proxy embarqué (voir nodejs-project/handler.mjs). */
export interface ProxyConfig { port: number; upstreamUrl: string; apiKey?: string; windowSize: number; autoWindow: boolean; rag: RagMode; npcEntityId?: string; kvAccel: boolean }
export function toProxyConfig(s: AppSettings): ProxyConfig {
  return { port: s.port, upstreamUrl: s.upstreamUrl, ...(s.apiKey ? { apiKey: s.apiKey } : {}), windowSize: windowTokens(s), autoWindow: s.autoWindow, rag: s.rag, ...(s.rag === 'npc' ? { npcEntityId: s.npcEntityId } : {}), kvAccel: s.kvAccel };
}

/** Stockage minimal (localStorage dans l'app, Map en test). */
export interface KeyValueStorage { getItem(k: string): string | null; setItem(k: string, v: string): void }
const KEY = 'mar.settings';
export function loadSettings(storage: KeyValueStorage): AppSettings {
  try { return normalizeSettings(JSON.parse(storage.getItem(KEY) ?? 'null')); } catch { return DEFAULT_SETTINGS; }
}
export function saveSettings(storage: KeyValueStorage, s: AppSettings): void { storage.setItem(KEY, JSON.stringify(normalizeSettings(s))); }
