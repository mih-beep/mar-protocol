import type { ProxyConfig } from '../logic/settings.js';
import type { RuntimeCapabilities } from '../logic/rag.js';
import type { VerifyResult } from '../logic/badge.js';

export interface ProxyStatus { running: boolean; port?: number; url?: string; error?: string }

/**
 * Tout ce que l'interface demande au moteur MAR embarqué. Deux implémentations : `NodeMobileBackend` (Node dans l'app) et
 * `MockBackend` (tests, aperçu dans un navigateur).
 */
export interface MARBackend {
  capabilities(): Promise<RuntimeCapabilities>;
  proxyStatus(): Promise<ProxyStatus>;
  startProxy(config: ProxyConfig): Promise<ProxyStatus>;
  stopProxy(): Promise<ProxyStatus>;
  /** Exporte toute la mémoire en un fichier .mar. */
  exportMar(): Promise<Uint8Array>;
  /** Vérifie un fichier .mar SANS l'importer. */
  verifyMar(bytes: Uint8Array): Promise<VerifyResult>;
  /** Importe (rien n'est écrasé : un conflit annule tout). */
  importMar(bytes: Uint8Array): Promise<{ imported: number; messagesAdded: number }>;
}
