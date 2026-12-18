/**
 * Disponibilité des modes de RAG selon ce que le runtime embarqué sait faire. Honnêteté d'abord : un mode indisponible est
 * grisé avec sa raison, jamais « activé » pour ne rien faire.
 */
import type { RagMode } from './settings.js';

/** Capacités annoncées par le runtime Node embarqué (voir nodejs-project/handler.mjs, méthode `capabilities`). */
export interface RuntimeCapabilities { nodeVersion: string; sqliteFts: boolean; embeddings: boolean }

export interface RagOption { mode: RagMode; label: string; enabled: boolean; reason?: string }

export function ragOptions(c: RuntimeCapabilities | null): RagOption[] {
  const unknown = c === null ? "runtime non démarré : capacités inconnues" : undefined;
  return [
    { mode: 'light', label: 'Léger (SQLite FTS5)', enabled: c?.sqliteFts === true, reason: c?.sqliteFts === false ? `node:sqlite absent (Node ${c.nodeVersion}) : il faut Node ≥ 22.5. Sans lui, la mémoire reste dans la fenêtre, sans recherche.` : unknown },
    { mode: 'semantic', label: 'Sémantique (embeddings locaux)', enabled: c?.embeddings === true, reason: c?.embeddings === false ? "configurer Ollama : pas encore disponible dans l'app Android (version actuelle)" : unknown },
    // Le mode Jeu-PNJ n'a besoin d'aucune recherche : le jeu désigne l'entité, MAR relit sa chaîne.
    { mode: 'npc', label: 'Jeu-PNJ (par identifiant d\'entité)', enabled: true }
  ];
}

/** Mode effectivement utilisable : celui demandé s'il est disponible, sinon le premier disponible (jamais un mode grisé). */
export function effectiveRag(requested: RagMode, c: RuntimeCapabilities | null): RagMode {
  const opts = ragOptions(c);
  return opts.find((o) => o.mode === requested && o.enabled)?.mode ?? opts.find((o) => o.enabled)!.mode;
}
