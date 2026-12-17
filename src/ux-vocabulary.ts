/**
 * Vocabulaire du mode débutant. Les mots techniques de `JARGON` n'apparaissent pas dans ce qu'une personne non technique voit
 * à l'écran ; ils restent disponibles en mode expert. `findJargon` sert aux tests de conformité (UI, réponses d'API, erreurs).
 *
 * Exception documentée : le message de port occupé reprend la formulation exigée par le cahier des charges (« Le port N est
 * déjà utilisé »). C'est la seule occurrence tolérée, listée dans `JARGON_EXEMPTIONS`.
 */

/** Mots interdits en mode débutant (insensibles à la casse, bornés par des frontières de mot). */
export const JARGON: readonly string[] = [
  'hash', 'checkpoint', 'windowSize', 'token', 'prefill', 'decode', 'KV cache', 'SSE', 'Ed25519', 'HMAC',
  'SHA-256', 'Merkle', 'CID', 'port', 'endpoint',
];

/** Phrases exactes tolérées même si elles contiennent un mot de `JARGON`. */
export const JARGON_EXEMPTIONS: readonly string[] = ['Le port '];

const JARGON_RE = new RegExp(`(?<![\\p{L}\\p{N}])(${JARGON.map((w) => w.replace(/[\\^$*+?.()|[\]{}]/g, '\\$&').replace(/ /g, '\\s+')).join('|')})s?(?![\\p{L}\\p{N}])`, 'giu');

/**
 * Renvoie les mots du vocabulaire technique trouvés dans `text`, une fois retirées les exceptions documentées.
 * Un tableau vide signifie que le texte est conforme au mode débutant.
 */
export function findJargon(text: string): string[] {
  let rest = text;
  for (const ex of JARGON_EXEMPTIONS) rest = rest.split(ex).join('');
  return [...rest.matchAll(JARGON_RE)].map((m) => m[0]);
}
