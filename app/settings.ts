/**
 * Réglages de l'application : mode débutant/expert et moteur de recherche (RAG) choisi. Fichier `settings.json` dans le dossier
 * de données, écrit de façon atomique en 0600. Ces réglages ne contiennent aucun secret et ne touchent jamais à la mémoire.
 */
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';

export const MODES = ['debutant', 'expert'] as const;
export type AppMode = (typeof MODES)[number];

export const RAG_CHOICES = ['classique', 'intelligent', 'jeu', 'personnalise'] as const;
export type RagChoice = (typeof RAG_CHOICES)[number];

export const SEMANTIC_MODES = ['hybrid', 'semantic'] as const;
export type SemanticMode = (typeof SEMANTIC_MODES)[number];

/** Moteur d'embeddings : le modèle local embarqué (défaut recommandé) ou un serveur Ollama (option avancée). */
export const SEMANTIC_BACKENDS = ['onnx', 'ollama'] as const;
export type SemanticBackend = (typeof SEMANTIC_BACKENDS)[number];

/** Serveur Ollama qui calcule les embeddings (pas de secret : une adresse et un nom de modèle). */
export interface OllamaEmbedSettings {
  url: string;
  model: string;
}

export interface AppSettings {
  mode: AppMode;
  rag: RagChoice;
  /** Recherche sémantique : mode (hybride ou sémantique seul), moteur choisi, serveur Ollama si ce moteur-là est utilisé. Absent tant que rien n'est activé. */
  semantic?: { mode: SemanticMode; backend?: SemanticBackend; ollama?: OllamaEmbedSettings };
}

/** Erreur de réglage refusé (valeur inconnue, champ inattendu) : le message est destiné à la personne. */
export class SettingsError extends Error {
  /** Code stable pour l'interface (qui le traduit) ; le message reste le texte de repli. */
  constructor(message: string, public readonly code: string, public readonly params?: Record<string, string>) {
    super(message);
    this.name = 'SettingsError';
  }
}

/** Réglages par défaut. Le moteur est « personnalise » seulement si un plugin est branché ; sinon « classique ». */
export function defaultSettings(hasPlugin: boolean): AppSettings {
  return { mode: 'debutant', rag: hasPlugin ? 'personnalise' : 'classique' };
}

/** Valide un changement partiel envoyé par l'interface. Tout champ inconnu ou valeur hors liste est refusé. */
export function parseSettingsPatch(input: Record<string, unknown>): Partial<AppSettings> {
  const out: Partial<AppSettings> = {};
  for (const [key, value] of Object.entries(input)) {
    if (key === 'mode') {
      if (!(MODES as readonly unknown[]).includes(value)) throw new SettingsError('Mode inconnu : choisissez « débutant » ou « expert ».', 'mode-unknown');
      out.mode = value as AppMode;
    } else if (key === 'rag') {
      if (!(RAG_CHOICES as readonly unknown[]).includes(value)) throw new SettingsError('Moteur de recherche inconnu.', 'rag-unknown');
      out.rag = value as RagChoice;
    } else {
      throw new SettingsError(`Réglage inconnu : ${key}.`, 'setting-unknown', { key });
    }
  }
  return out;
}

/**
 * Lit les réglages. Fichier absent, illisible ou valeur invalide : la valeur par défaut s'applique pour ce champ, sans erreur
 * (un réglage abîmé ne doit jamais empêcher l'application de démarrer).
 */
export async function readSettings(file: string, defaults: AppSettings): Promise<AppSettings> {
  let raw: unknown;
  try { raw = JSON.parse(await fsp.readFile(file, 'utf8')); } catch { return { ...defaults }; }
  const r = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const sem = (typeof r.semantic === 'object' && r.semantic !== null ? r.semantic : undefined) as Record<string, unknown> | undefined;
  const ollama = (sem && typeof sem.ollama === 'object' && sem.ollama !== null ? sem.ollama : undefined) as Record<string, unknown> | undefined;
  // Réglage ancien (Ollama seul, sans moteur choisi) : il reste Ollama. Sans rien : pas de moteur choisi.
  const backend = (SEMANTIC_BACKENDS as readonly unknown[]).includes(sem?.backend) ? (sem?.backend as SemanticBackend) : (ollama ? 'ollama' : undefined);
  const semantic = sem ? {
    mode: (SEMANTIC_MODES as readonly unknown[]).includes(sem.mode) ? (sem.mode as SemanticMode) : 'hybrid' as SemanticMode,
    ...(backend ? { backend } : {}),
    ...(ollama && typeof ollama.url === 'string' && typeof ollama.model === 'string' ? { ollama: { url: ollama.url, model: ollama.model } } : {}),
  } : undefined;
  return {
    mode: (MODES as readonly unknown[]).includes(r.mode) ? (r.mode as AppMode) : defaults.mode,
    rag: (RAG_CHOICES as readonly unknown[]).includes(r.rag) ? (r.rag as RagChoice) : defaults.rag,
    ...(semantic ? { semantic } : {}),
  };
}

/** Vrai si le fichier de réglages enregistre explicitement un moteur de recherche (sinon, l'auto-détection peut décider). */
export async function savedRagChoice(file: string): Promise<boolean> {
  try {
    const raw = JSON.parse(await fsp.readFile(file, 'utf8')) as Record<string, unknown>;
    return typeof raw === 'object' && raw !== null && (RAG_CHOICES as readonly unknown[]).includes(raw.rag);
  } catch {
    return false;
  }
}

/** Écrit les réglages de façon atomique (fichier temporaire puis renommage), en 0600 sous POSIX. */
export async function writeSettings(file: string, settings: AppSettings): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  const out = { mode: settings.mode, rag: settings.rag, ...(settings.semantic ? { semantic: settings.semantic } : {}) };
  await fsp.writeFile(tmp, JSON.stringify(out, null, 2) + '\n', { mode: 0o600 });
  await fsp.rename(tmp, file);
}
