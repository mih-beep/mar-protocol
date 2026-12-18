import type { ProxyConfig } from '../logic/settings.js';
import type { RuntimeCapabilities } from '../logic/rag.js';
import type { VerifyResult } from '../logic/badge.js';

export interface ProxyStatus { running: boolean; port?: number; url?: string; error?: string }

/** État de l'index sémantique. `reason` = 'model-changed' si l'index a été calculé avec un autre modèle (à refaire). */
export interface RagStatus { indexed: number; invalid: boolean; reason: string | null; bytes: number }
/** Progression de l'indexation : `done` passages sur `total`. */
export interface RagProgress { done: number; total: number }
export interface RagIndexResult { indexed: number; skipped: number; errors: number }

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
  /** État de l'index sémantique (sans charger le modèle). Échoue clairement si le modèle n'est pas embarqué. */
  ragStatus(): Promise<RagStatus>;
  /** Indexe toutes les mémoires ; `onProgress` reçoit la progression pendant le calcul. */
  ragIndex(onProgress?: (p: RagProgress) => void): Promise<RagIndexResult>;
}
