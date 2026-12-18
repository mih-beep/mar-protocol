import type { MARBackend, ProxyStatus, RagIndexResult, RagProgress, RagStatus } from './types.js';
import type { ProxyConfig } from '../logic/settings.js';
import { proxyUrl } from '../logic/settings.js';
import type { RuntimeCapabilities } from '../logic/rag.js';
import type { VerifyResult } from '../logic/badge.js';

/** Moteur factice : sert aux tests et à l'aperçu dans un navigateur. Il ne stocke rien de réel. */
export class MockBackend implements MARBackend {
  running = false; lastConfig?: ProxyConfig; imported: Uint8Array[] = [];
  constructor(public caps: RuntimeCapabilities = { nodeVersion: '18.20.0', sqliteFts: false, embeddings: false }, public failStart?: string) {}
  async capabilities() { return this.caps; }
  async proxyStatus(): Promise<ProxyStatus> { return this.running ? { running: true, port: this.lastConfig!.port, url: proxyUrl(this.lastConfig!.port) } : { running: false }; }
  async startProxy(c: ProxyConfig): Promise<ProxyStatus> {
    if (this.failStart) return { running: false, error: this.failStart };
    this.running = true; this.lastConfig = c; return this.proxyStatus();
  }
  async stopProxy(): Promise<ProxyStatus> { this.running = false; return { running: false }; }
  async exportMar(): Promise<Uint8Array> { return new TextEncoder().encode('MAR-MOCK'); }
  async verifyMar(b: Uint8Array): Promise<VerifyResult> { return new TextDecoder().decode(b).startsWith('MAR-MOCK') ? { ok: true, sessions: 1, messages: 2 } : { ok: false, error: 'fichier altéré (simulation)' }; }
  async importMar(b: Uint8Array) { this.imported.push(b); return { imported: 1, messagesAdded: 2 }; }
  // Aperçu : même refus que le vrai moteur quand le modèle manque, et aucune indexation simulée (rien n'est calculé ici).
  async ragStatus(): Promise<RagStatus> {
    if (!this.caps.embeddings) throw new Error('modèle sémantique absent (aperçu)');
    return { indexed: 0, invalid: false, reason: null, bytes: 0 };
  }
  async ragIndex(onProgress?: (p: RagProgress) => void): Promise<RagIndexResult> {
    if (!this.caps.embeddings) throw new Error('modèle sémantique absent (aperçu)');
    onProgress?.({ done: 0, total: 0 });
    return { indexed: 0, skipped: 0, errors: 0 };
  }
}
