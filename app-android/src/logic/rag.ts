/**
 * Disponibilité des modes de RAG selon ce que le runtime embarqué sait faire. Honnêteté d'abord : un mode indisponible est
 * grisé avec sa raison, jamais « activé » pour ne rien faire.
 */
import type { RagMode } from './settings.js';

/** Capacités annoncées par le runtime Node embarqué (voir nodejs-project/handler.mjs, méthode `capabilities`). */
export interface RuntimeCapabilities { nodeVersion: string; sqliteFts: boolean; embeddings: boolean }

export interface RagOption { mode: RagMode; label: string; enabled: boolean; reason?: string }

/** Modèle sémantique embarqué dans l'APK complète (voir app-android/model-manifest.json). Aucun réseau : tout reste sur le téléphone. */
export const SEMANTIC_MODEL = { name: 'multilingual-e5-small', sizeMb: 118, dimensions: 384 } as const;
export const SEMANTIC_INFO = `Modèle : ${SEMANTIC_MODEL.name} · ~${SEMANTIC_MODEL.sizeMb} Mo · 0 réseau · ${SEMANTIC_MODEL.dimensions} dim`;

export function ragOptions(c: RuntimeCapabilities | null): RagOption[] {
  const unknown = c === null ? "runtime non démarré : capacités inconnues" : undefined;
  return [
    { mode: 'light', label: 'Léger (SQLite FTS5)', enabled: c?.sqliteFts === true, reason: c?.sqliteFts === false ? `node:sqlite absent (Node ${c.nodeVersion}) : il faut Node ≥ 22.5. Sans lui, la mémoire reste dans la fenêtre, sans recherche.` : unknown },
    { mode: 'semantic', label: 'Sémantique (modèle embarqué, recommandé)', enabled: c?.embeddings === true, reason: c?.embeddings === false ? "modèle absent de cette version de l'app : la recherche par mots reste disponible" : unknown },
    // Le mode Jeu-PNJ n'a besoin d'aucune recherche : le jeu désigne l'entité, MAR relit sa chaîne.
    { mode: 'npc', label: 'Jeu-PNJ (par identifiant d\'entité)', enabled: true }
  ];
}

/** Ce qu'il faut dire de l'index, en une ligne. Sans jargon : « passages », « Mo », jamais « embeddings » ni « vecteurs ». */
export function indexSummary(s: { indexed: number; invalid: boolean; bytes: number }): string {
  if (s.invalid) return "L'index a été calculé avec un autre modèle : relancez « Indexer ».";
  if (s.indexed === 0) return "Rien n'est encore indexé. Cliquez sur « Indexer ».";
  return `${s.indexed} passage(s) indexé(s) · ${(s.bytes / 1048576).toFixed(1)} Mo sur ce téléphone`;
}

/** Libellé de la progression d'une indexation. */
export function progressLabel(p: { done: number; total: number }): string {
  return p.total === 0 ? 'Rien à indexer' : `${p.done} / ${p.total} passages`;
}

/** Mode effectivement utilisable : celui demandé s'il est disponible, sinon le premier disponible (jamais un mode grisé). */
export function effectiveRag(requested: RagMode, c: RuntimeCapabilities | null): RagMode {
  const opts = ragOptions(c);
  return opts.find((o) => o.mode === requested && o.enabled)?.mode ?? opts.find((o) => o.enabled)!.mode;
}
