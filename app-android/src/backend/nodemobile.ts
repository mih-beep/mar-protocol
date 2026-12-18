/**
 * Pont avec le Node embarqué (plugin `@capawesome/capacitor-nodejs`, Node.js 24.5 : `node:sqlite` y est natif).
 *
 * NON VALIDÉ sur un appareil. La documentation du plugin (capawesome.io, page Node.js) donne : côté page, `send({ eventName, args })`
 * et l'événement « message » ; côté Node, `channel.on('nom', (...args) => …)`. `payloadOf` accepte donc aussi bien la valeur seule que le tableau à un élément.
 * Le protocole du canal est testé (tests/android-app.test.ts) contre le vrai gestionnaire, via un canal en mémoire.
 * Protocole : requête { id, method, params } sur l'événement « mar:req » ; réponse { id, ok, result | error } sur « mar:res ».
 * Les octets (.mar) circulent en base64 (le canal ne porte que du JSON).
 */
import type { MARBackend, ProxyStatus, RagIndexResult, RagProgress, RagStatus } from './types.js';
import type { ProxyConfig } from '../logic/settings.js';
import type { RuntimeCapabilities } from '../logic/rag.js';
import type { VerifyResult } from '../logic/badge.js';
import { Journal, summarizeMessage } from '../logic/journal.js';

export interface NodeChannel {
  send(event: string, payload: unknown): void | Promise<void>;
  on(event: string, listener: (payload: unknown) => void): void;
}
export class BackendError extends Error { constructor(m: string) { super(m); this.name = 'BackendError'; } }

export const toBase64 = (b: Uint8Array): string => { let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); };
export const fromBase64 = (s: string): Uint8Array => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** Délai de l'indexation complète : un téléphone peut mettre longtemps à vectoriser toute une mémoire. Au-delà, l'interface le signale. */
export const INDEX_TIMEOUT_MS = 30 * 60_000;

export class NodeMobileBackend implements MARBackend {
  private seq = 0;
  private progress?: (p: RagProgress) => void;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  constructor(private readonly ch: NodeChannel, private readonly timeoutMs = 60_000) {
    ch.on('mar:res', (p) => {
      const r = p as { id?: number; ok?: boolean; result?: unknown; error?: string };
      const w = typeof r.id === 'number' ? this.pending.get(r.id) : undefined;
      if (!w) return; this.pending.delete(r.id!); clearTimeout(w.timer);
      if (r.ok) w.resolve(r.result); else w.reject(new BackendError(r.error ?? 'erreur inconnue'));
    });
    ch.on('mar:progress', (p) => this.progress?.(p as RagProgress));
  }
  private call<T>(method: string, params: unknown = {}, timeoutMs = this.timeoutMs): Promise<T> {
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new BackendError(`le moteur MAR n'a pas répondu (${method}, ${timeoutMs} ms)`)); }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      Promise.resolve(this.ch.send('mar:req', { id, method, params })).catch((e: Error) => { this.pending.delete(id); clearTimeout(timer); reject(new BackendError(e.message)); });
    });
  }
  capabilities() { return this.call<RuntimeCapabilities>('capabilities'); }
  proxyStatus() { return this.call<ProxyStatus>('proxyStatus'); }
  startProxy(config: ProxyConfig) { return this.call<ProxyStatus>('startProxy', config); }
  stopProxy() { return this.call<ProxyStatus>('stopProxy'); }
  async exportMar() { return fromBase64((await this.call<{ base64: string }>('exportMar')).base64); }
  verifyMar(bytes: Uint8Array) { return this.call<VerifyResult>('verifyMar', { base64: toBase64(bytes) }); }
  importMar(bytes: Uint8Array) { return this.call<{ imported: number; messagesAdded: number }>('importMar', { base64: toBase64(bytes) }); }
  ragStatus() { return this.call<RagStatus>('ragStatus'); }
  async ragIndex(onProgress?: (p: RagProgress) => void): Promise<RagIndexResult> {
    this.progress = onProgress;
    try { return await this.call<RagIndexResult>('ragIndex', {}, INDEX_TIMEOUT_MS); } finally { this.progress = undefined; }
  }
}

/**
 * Forme de la valeur reçue : seule, ou dans un tableau à un élément (selon la version du plugin). Même règle côté Node (main.mjs).
 */
export function payloadOf(args: unknown): unknown {
  let v: unknown = Array.isArray(args) && args.length === 1 ? args[0] : args;
  while (Array.isArray(v) && v.length === 1) v = v[0];
  return v;
}

/** Sous-ensemble du plugin `Nodejs` utilisé ici. Typage structurel : ce fichier n'importe pas le plugin, donc il reste testable sans Android. */
export interface NodejsPluginLike {
  start(): Promise<unknown>;
  isReady(): Promise<{ ready: boolean }>;
  send(options: { eventName: string; args: unknown[] }): Promise<unknown>;
  addListener(eventName: 'message' | 'ready', listener: (event: unknown) => void): Promise<unknown>;
}

/** Texte d'une erreur, qu'elle soit une `Error`, un objet `{ message }` ou autre chose. */
const messageOf = (e: unknown): string => {
  if (e instanceof Error) return e.message;
  const m = (e as { message?: unknown } | null)?.message;
  return typeof m === 'string' ? m : String(e);
};

/**
 * Relie NodeChannel au plugin Capawesome. Le plugin livre tous les messages sur l'événement « message » : on les répartit par eventName.
 * Le listener « message » doit être enregistré avant `start()` (c'est l'ordre utilisé dans ui/main.ts).
 * Avec `journal`, chaque message du moteur est journalisé sans ses valeurs (voir summarizeMessage).
 */
export function nodejsChannel(plugin: NodejsPluginLike, journal?: Journal): NodeChannel {
  const listeners = new Map<string, Array<(payload: unknown) => void>>();
  void plugin.addListener('message', (event: unknown) => {
    const e = event as { eventName?: string; args?: unknown };
    const name = e.eventName ?? '';
    const payload = payloadOf(e.args);
    // La progression d'une indexation arrive plusieurs fois par seconde : elle ne va pas dans le journal (seul le résultat y figure).
    if (name !== 'mar:progress') journal?.add(name === 'mar:error' ? 'error' : 'message', summarizeMessage(name, payload));
    if (name === 'mar:ready') {
      const node = (payload as { node?: unknown } | null)?.node;
      if (typeof node === 'string') journal?.setEngine({ nodeVersion: node });
    }
    for (const l of listeners.get(name) ?? []) l(payload);
  });
  return {
    send: async (eventName, payload) => { await plugin.send({ eventName, args: [payload] }); },
    on: (eventName, listener) => { listeners.set(eventName, [...(listeners.get(eventName) ?? []), listener]); },
  };
}

export interface StartOptions {
  /** Délai d'attente du « ready » après start(), en ms. */
  timeoutMs?: number;
  /** Journal où consigner chaque étape (et l'état du moteur). */
  journal?: Journal;
}

/**
 * Démarre le Node embarqué et attend qu'il soit prêt : le plugin n'accepte aucun envoi avant (« send » n'est disponible qu'une fois prêt).
 * Le listener « ready » est posé avant start(). Un redémarrage après recréation de l'activité renvoie NODE_ALREADY_RUNNING : ce n'est pas une erreur.
 * Chaque étape est consignée dans le journal ; un échec laisse l'état (erreur_start ou delai_depasse) et son message dans le diagnostic.
 */
export async function startNodejs(plugin: NodejsPluginLike, opts: StartOptions = {}): Promise<void> {
  const { timeoutMs = 60_000, journal } = opts;
  journal?.setEngine({ pluginPresent: true, state: 'non_demarre' });
  let markReady!: () => void;
  const ready = new Promise<void>((resolve) => { markReady = () => resolve(); });
  await plugin.addListener('ready', () => {
    journal?.add('ready', 'événement « ready » du plugin');
    journal?.setEngine({ state: 'ready_recu' });
    markReady();
  });
  journal?.add('start', 'appel de Nodejs.start()');
  journal?.setEngine({ state: 'start_appele' });
  try {
    await plugin.start();
  } catch (e) {
    const code = (e as { code?: string }).code ?? String(e);
    if (!code.includes('NODE_ALREADY_RUNNING')) {
      const message = messageOf(e);
      journal?.add('error', `start() a échoué : ${message}`);
      journal?.setEngine({ state: 'erreur_start', startError: message });
      throw e;
    }
    journal?.add('info', 'moteur déjà lancé (NODE_ALREADY_RUNNING) : rien à relancer');
  }
  if ((await plugin.isReady()).ready) {
    journal?.setEngine({ state: 'ready_recu' });
    return;
  }
  let timer!: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`le moteur MAR ne répond pas après ${timeoutMs / 1000} s`)), timeoutMs); });
  try {
    await Promise.race([ready, timeout]);
  } catch (e) {
    const message = messageOf(e);
    journal?.add('error', message);
    journal?.setEngine({ state: 'delai_depasse', startError: message });
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
