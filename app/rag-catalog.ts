/**
 * Catalogue des moteurs de recherche proposés à la personne (F.1). En mode débutant : un nom simple, une phrase qui dit ce que
 * le moteur fait de mieux, et une raison claire quand il est indisponible. En mode expert seulement : le nom technique du moteur.
 */
import type { AppMode, RagChoice, SemanticBackend } from './settings.js';

/**
 * État du moteur sémantique. L'interface traduit chaque valeur par sa clé `rag.semantic.state.<valeur>`.
 * `local-missing` : le modèle local n'est pas installé sur ce poste. `engine-missing` : le moteur local (paquet) manque.
 */
export type SemanticState = 'ready' | 'not-configured' | 'unreachable' | 'model-missing' | 'model-changed' | 'local-missing' | 'engine-missing' | 'error';

export interface RagEnvironment {
  /** Le moteur Classique (SQLite FTS5) peut-il être ouvert ici ? */
  hasSqlite: boolean;
  /** Le moteur sémantique est-il activé et validé (le modèle local répond, ou Ollama a répondu à un test) ? */
  semanticReady?: boolean;
  /** Moteur d'embeddings activé, pour le texte expert. */
  semanticBackend?: SemanticBackend;
  /** État détaillé du moteur sémantique, pour expliquer pourquoi il est indisponible. */
  semanticState?: SemanticState;
  /** Nom du plugin MAR_RAG_Interface branché (MAR_APP_RAG), s'il existe. */
  pluginName?: string;
  /** Nom de l'adaptateur de jeu configuré, s'il existe. Aucun n'est livré dans cette version. */
  gameAdapter?: string;
}

interface RagDefinition {
  label: string;
  help: string;
  available: (env: RagEnvironment) => boolean;
  unavailableReason: string;
  engine: (env: RagEnvironment) => string;
  expertNote: string;
}

const DEFINITIONS: Record<RagChoice, RagDefinition> = {
  classique: {
    label: 'Classique',
    help: 'Retrouve les mots exacts de vos conversations. Zéro installation, fonctionne partout.',
    available: (env) => env.hasSqlite,
    unavailableReason: 'Cette version de Node ne fournit pas la base de recherche intégrée (Node 22.5 ou plus est requis).',
    engine: () => 'MARLocalRag · SQLite FTS5 (classement BM25)',
    expertNote: "Index dans le dossier de données (rag/index.sqlite), reconstruit à partir de la mémoire scellée. Rien n'est modifié dans la mémoire.",
  },
  intelligent: {
    label: 'Sémantique',
    help: 'Comprend le sens : « budget » retrouve « financement annuel ». Calcul sur ce poste, sans serveur, avec le modèle local.',
    available: (env) => env.semanticReady === true,
    unavailableReason: "La recherche sémantique n'est pas activée : activez le modèle local (recommandé) ou configurez Ollama.",
    engine: (env) => (env.semanticBackend === 'ollama'
      ? 'Embeddings Ollama · index JSONL · fusion RRF avec la recherche par mots'
      : 'Modèle local multilingual-e5-small (ONNX, hors ligne) · index JSONL · fusion RRF avec la recherche par mots'),
    expertNote: 'Index dans rag/embeddings. Chaque passage est relu et vérifié dans la mémoire scellée avant envoi.',
  },
  jeu: {
    label: 'Jeu vidéo',
    help: "Pour développeurs de jeux : sélection directe par l'identifiant que fournit le moteur de jeu.",
    available: (env) => Boolean(env.gameAdapter),
    unavailableReason: "Pour développeurs de jeux. Aucun adaptateur de jeu n'est configuré.",
    engine: () => 'Sélection par identifiant (adaptateur jeu)',
    expertNote: 'Activé seulement si un adaptateur jeu est configuré.',
  },
  personnalise: {
    label: 'Personnalisé',
    help: 'Un moteur que vous ou votre équipe branchez (Qdrant, Chroma, LlamaIndex…).',
    available: (env) => Boolean(env.pluginName),
    unavailableReason: "Aucun moteur personnalisé n'est branché pour l'instant.",
    engine: (env) => env.pluginName ?? 'MAR_RAG_Interface (aucun plugin)',
    expertNote: 'Plugin chargé au démarrage depuis la variable MAR_APP_RAG.',
  },
};

export interface RagOption {
  id: RagChoice;
  label: string;
  help: string;
  available: boolean;
  /** Raison lisible quand le moteur est indisponible. */
  unavailableReason?: string;
  /** Pour le moteur sémantique : état détaillé (la raison ci-dessus reste la même). */
  semanticState?: SemanticState;
  /** Présents seulement en mode expert. */
  engine?: string;
  expertNote?: string;
}

/** Options à afficher. En mode débutant, aucun nom technique n'est renvoyé. */
export function ragOptions(env: RagEnvironment, mode: AppMode): RagOption[] {
  return (Object.keys(DEFINITIONS) as RagChoice[]).map((id) => {
    const d = DEFINITIONS[id];
    const available = d.available(env);
    const base: RagOption = {
      id, label: d.label, help: d.help, available, ...(available ? {} : { unavailableReason: d.unavailableReason }),
      ...(id === 'intelligent' ? { semanticState: env.semanticState ?? 'not-configured' } : {}),
    };
    return mode === 'expert' ? { ...base, engine: d.engine(env), expertNote: d.expertNote } : base;
  });
}

export interface ResolvedRag {
  /** Moteur réellement utilisé pour cette question. */
  engine: 'classique' | 'personnalise' | 'semantic' | 'none';
  /** Message expliquant un repli (choix indisponible). */
  note?: string;
  /** Même repli, en données : l'interface le traduit à partir des identifiants de moteur. */
  fallback?: { from: RagChoice; to: RagChoice };
  /** Aucun moteur disponible (l'interface affiche son propre message). */
  none?: boolean;
}

/**
 * Choisit le moteur effectif. Si le choix n'est pas disponible, on se replie sur Classique puis sur le plugin, avec un
 * message ; sans aucun moteur, la conversation continue avec les derniers échanges seulement.
 */
export function resolveRag(choice: RagChoice, env: RagEnvironment): ResolvedRag {
  const order: RagChoice[] = [choice, 'classique', 'personnalise'];
  for (const id of order) {
    if (id !== 'classique' && id !== 'personnalise' && id !== 'intelligent') continue;
    if (!DEFINITIONS[id].available(env)) continue;
    const engine = id === 'personnalise' ? 'personnalise' : id === 'intelligent' ? 'semantic' : 'classique';
    return id === choice ? { engine } : { engine, note: `${DEFINITIONS[choice].label} n'est pas disponible : ${DEFINITIONS[id].label} est utilisé à la place.`, fallback: { from: choice, to: id } };
  }
  return { engine: 'none', note: "Aucun moteur de recherche n'est disponible : seuls les derniers échanges sont envoyés.", none: true };
}

export function ragLabel(choice: RagChoice): string {
  return DEFINITIONS[choice].label;
}

export function ragUnavailableReason(choice: RagChoice): string {
  return DEFINITIONS[choice].unavailableReason;
}
