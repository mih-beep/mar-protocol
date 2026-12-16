/**
 * Pont avec le Node embarqué (plugin `capacitor-nodejs`, qui s'appuie sur nodejs-mobile).
 *
 * NON VALIDÉ sur un appareil : l'API du plugin (start / send / addListener) est utilisée telle que documentée par son auteur et peut
 * différer selon la version installée. Le protocole du canal, lui, est testé (tests/android-app.test.ts) contre le vrai gestionnaire.
 * Protocole : requête { id, method, params } sur l'événement « mar:req » ; réponse { id, ok, result | error } sur « mar:res ».
 * Les octets (.mar) circulent en base64 (le canal ne porte que du JSON).
 */
import type { MARBackend, ProxyStatus } from './types.js';
import type { ProxyConfig } from '../logic/settings.js';
import type { RuntimeCapabilities } from '../logic/rag.js';
import type { VerifyResult } from '../logic/badge.js';

export interface NodeChannel {
  send(event: string, payload: unknown): void | Promise<void>;
  on(event: string, listener: (payload: unknown) => void): void;
}
export class BackendError extends Error { constructor(m: string) { super(m); this.name = 'BackendError'; } }

export const toBase64 = (b: Uint8Array): string => { let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); };
export const fromBase64 = (s: string): Uint8Array => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export class NodeMobileBackend implements MARBackend {
  private seq = 0;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  constructor(private readonly ch: NodeChannel, private readonly timeoutMs = 60_000) {
    ch.on('mar:res', (p) => {
      const r = p as { id?: number; ok?: boolean; result?: unknown; error?: string };
      const w = typeof r.id === 'number' ? this.pending.get(r.id) : undefined;
      if (!w) return; this.pending.delete(r.id!); clearTimeout(w.timer);
      if (r.ok) w.resolve(r.result); else w.reject(new BackendError(r.error ?? 'erreur inconnue'));
    });
  }
  private call<T>(method: string, params: unknown = {}): Promise<T> {
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new BackendError(`le moteur MAR n'a pas répondu (${method}, ${this.timeoutMs} ms)`)); }, this.timeoutMs);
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
}
