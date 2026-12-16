/**
 * Utilitaires de portabilité (Linux, macOS, Windows) : ordre déterministe, noms d'entrées POSIX, suppression de dossiers.
 * Aucune dépendance. Ne dépend d'aucun autre module du SDK.
 */
import * as fs from 'node:fs';

/** Vrai sous Windows. Les tests et le code qui dépendent des permissions POSIX (chmod, mode 0600) le testent. */
export const IS_WIN = process.platform === 'win32';

/** Comparaison par point de code (indépendante de la locale et de l'ordre renvoyé par le système de fichiers). */
export function byCodepoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Liste un dossier dans un ordre fixé. L'ordre de `readdirSync` dépend du système de fichiers et ne doit jamais influer sur un résultat. */
export function listDirSorted(dir: string): string[] {
  return fs.readdirSync(dir).sort(byCodepoint);
}

/**
 * Supprime un dossier temporaire. Sous Windows, un fichier vient parfois d'être fermé et reste verrouillé quelques
 * millisecondes (antivirus, indexation) : Node réessaie. À n'appeler qu'APRÈS avoir fermé les bases et les descripteurs.
 */
export function removeTree(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

/**
 * Vérifie un nom d'entrée d'archive avant toute utilisation. Refuse plutôt que de normaliser : un `\` ou un chemin
 * absolu n'a pas de sens dans un .mar, et « réparer » le nom ouvrirait la porte à un Zip Slip déguisé.
 */
export function isSafeEntryName(name: string): boolean {
  if (name.length === 0 || name.length > 200) return false;
  if (name.includes('\\') || name.startsWith('/') || /^[A-Za-z]:/.test(name) || name.includes('\0')) return false;
  if (name.endsWith('/')) return false;
  return name.split('/').every((p) => p !== '' && p !== '.' && p !== '..');
}

/**
 * Nom de session accepté à la LECTURE : sessions anciennes comprises, casse mixte incluse. C'est la seule définition du
 * dépôt : les modules qui lisent ou valident un identifiant de session l'importent d'ici.
 */
export const SESSION_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Nom d'une session CRÉÉE par une requête : minuscules uniquement. Les sessions existantes ne sont jamais renommées. */
export const NEW_SESSION_RE = /^[a-z0-9_-]{1,64}$/;

/** Refus de création de session. `invalid` : nom mal formé ; `case-collision` : une session diffère seulement par la casse. */
export class SessionNameError extends Error {
  readonly code: 'invalid' | 'case-collision';
  constructor(message: string, code: 'invalid' | 'case-collision') {
    super(message);
    this.name = 'SessionNameError';
    this.code = code;
  }
}

/**
 * Vérifie qu'un nom peut CRÉER une session dans un store qui contient déjà `existing`. Ne renomme rien : on refuse.
 * Pourquoi : `Alice` et `alice` seraient deux sessions pour l'utilisateur, et un système de fichiers insensible à la
 * casse (Windows, macOS) les ferait se heurter sur le disque. `requireLowercase: false` sert à l'import d'un .mar écrit
 * par une version antérieure : son nom est gardé tel quel, seule la collision est refusée.
 */
export function assertNewSession(name: string, existing: Iterable<string>, opts: { requireLowercase?: boolean } = {}): void {
  const re = (opts.requireLowercase ?? true) ? NEW_SESSION_RE : SESSION_RE;
  if (!re.test(name)) {
    throw new SessionNameError(`session « ${name} » : une nouvelle session s'écrit en minuscules (lettres, chiffres, _ et -, 64 caractères max)`, 'invalid');
  }
  for (const other of existing) {
    if (other !== name && other.toLowerCase() === name.toLowerCase()) {
      throw new SessionNameError(`session « ${name} » refusée : la session « ${other} » existe déjà avec une autre casse (aucune donnée modifiée)`, 'case-collision');
    }
  }
}

/** Groupes de sessions dont les noms ne diffèrent que par la casse. Lecture seule : sert à `mar doctor`. */
export function sessionCaseCollisions(names: Iterable<string>): string[][] {
  const groups = new Map<string, Set<string>>();
  for (const n of names) {
    const key = n.toLowerCase();
    const g = groups.get(key) ?? new Set<string>();
    g.add(n);
    groups.set(key, g);
  }
  return [...groups.values()].filter((g) => g.size > 1).map((g) => [...g].sort(byCodepoint));
}
