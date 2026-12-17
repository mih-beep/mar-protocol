/**
 * Erreurs présentées à une personne non technique. Une erreur système brute (code, pile d'appel, nom de protocole) n'est
 * jamais affichée telle quelle : `humanError` la classe et renvoie un message en français simple, que l'interface et l'API
 * peuvent montrer tel quel. Le `kind` reste disponible pour l'interface et les tests.
 */

export type HumanErrorKind =
  | 'port-busy'
  | 'no-write-access'
  | 'disk-full'
  | 'file-altered'
  | 'file-version'
  | 'key-missing'
  | 'key-wrong'
  | 'engine-unreachable'
  | 'engine-error'
  | 'unknown';

export interface HumanErrorContext {
  /** Port demandé (message « Le port N est déjà utilisé »). */
  port?: number;
  /** Dossier de mémoire concerné (message « ne peut pas écrire dans le dossier »). */
  dir?: string;
}

export interface HumanError {
  kind: HumanErrorKind;
  message: string;
}

const MESSAGES: Record<HumanErrorKind, (c: HumanErrorContext) => string> = {
  'port-busy': (c) => (c.port !== undefined
    ? `Le port ${c.port} est déjà utilisé. Voulez-vous que MAR en choisisse un autre ?`
    : 'Le port est déjà utilisé. Voulez-vous que MAR en choisisse un autre ?'),
  'no-write-access': (c) => `MAR ne peut pas écrire dans le dossier de mémoire${c.dir ? ` (${c.dir})` : ''}. Vérifiez les droits de ce dossier.`,
  'disk-full': () => 'Le disque est plein : MAR ne peut plus enregistrer. Libérez de la place, puis réessayez.',
  'file-altered': () => "Ce fichier de mémoire a été modifié ou endommagé, MAR ne peut pas l'ouvrir. Rien n'a été changé dans votre mémoire.",
  'file-version': () => "Ce fichier vient d'une version plus récente de MAR. Mettez MAR à jour pour l'ouvrir.",
  'key-missing': () => 'Cette mémoire est protégée par une clé. Ajoutez votre clé pour continuer.',
  'key-wrong': () => "La clé ne correspond pas à cette mémoire. Vérifiez que c'est bien la bonne clé.",
  'engine-unreachable': () => 'Le moteur de réponses (Ollama) ne répond pas. Vérifiez qu\'il est lancé sur cet ordinateur.',
  'engine-error': () => 'Le moteur de réponses a renvoyé une erreur. Vérifiez le modèle choisi, puis réessayez.',
  unknown: () => "Une erreur inattendue est survenue. Rien n'a été perdu : réessayez, et si elle revient, ouvrez l'aide.",
};

/** Déduit le type d'erreur d'une erreur système ou de l'une des erreurs de MAR. */
export function classifyError(err: unknown): HumanErrorKind {
  const e = (typeof err === 'object' && err !== null ? err : {}) as { code?: unknown; message?: unknown; cause?: { code?: unknown } };
  const code = typeof e.code === 'string' ? e.code : '';
  switch (code) {
    case 'EADDRINUSE': return 'port-busy';
    case 'EACCES': case 'EPERM': case 'EROFS': return 'no-write-access';
    case 'ENOSPC': return 'disk-full';
    case 'MAR_CORRUPT': return 'file-altered';
    case 'MAR_VERSION': return 'file-version';
    default: break;
  }
  const message = typeof e.message === 'string' ? e.message : '';
  const cause = typeof e.cause?.code === 'string' ? e.cause.code : '';
  if (['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH'].includes(cause) || /fetch failed/.test(message)) return 'engine-unreachable';
  if (/\[MAR-Ollama\]/.test(message)) return 'engine-error';
  return 'unknown';
}

/**
 * Message humain pour une erreur. `source` est un `kind` connu (quand l'appelant sait ce qui s'est passé) ou une erreur
 * dont le type est déduit. Une erreur inconnue donne un message générique, jamais son texte brut.
 */
export function humanError(source: HumanErrorKind | unknown, context: HumanErrorContext = {}): HumanError {
  const kind: HumanErrorKind = typeof source === 'string' && source in MESSAGES ? (source as HumanErrorKind) : classifyError(source);
  return { kind, message: MESSAGES[kind](context) };
}
