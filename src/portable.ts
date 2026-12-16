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
