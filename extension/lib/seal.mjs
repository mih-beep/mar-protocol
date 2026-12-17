// Sceau du journal de MAR Observateur : une chaîne de hachages SHA-256, sans clé.
//
// Chaque enregistrement contient le hachage du précédent. Modifier, réordonner, supprimer ou insérer un
// enregistrement se voit à la vérification. Tronquer la fin ne se voit PAS : la chaîne seule ne l'empêche pas.
// Pour cela, l'export porte le nombre d'enregistrements et le dernier hachage ; les conserver ailleurs permet
// de le détecter. Ce sceau ne prouve pas qui a écrit le journal : il n'est pas signé.
//
// Module pur (aucune API de navigateur) : il est importé par le service worker et par les tests Node.

export const FORMAT = 'mar-observateur/1';
/** Sites observés. Chaque entrée correspond à une règle d'hôte dans manifest.json et à un adaptateur (adapters.js). */
export const ALLOWED_HOSTS = Object.freeze(['chatgpt.com', 'chat.openai.com', 'claude.ai', 'gemini.google.com']);
/** Taille maximale d'un texte (caractères), pour borner le stockage local. */
export const MAX_TEXT = 200_000;
/** Hachage du « précédent » du premier enregistrement. */
export const GENESIS = '0'.repeat(64);

/** JSON déterministe : clés triées à chaque niveau. Deux objets égaux donnent toujours la même chaîne. */
export function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
}

/** SHA-256 en hexadécimal, via WebCrypto (disponible dans les navigateurs et dans Node ≥ 19). */
export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Corps haché d'un enregistrement : tout sauf `prev` et `hash`. */
const bodyOf = (r) => ({ index: r.index, host: r.host, user: r.user, assistant: r.assistant, observedAt: r.observedAt });

/** Valide un échange observé avant de le sceller. Lève une erreur explicite sinon. */
export function validateExchange(input) {
  if (input === null || typeof input !== 'object') throw new TypeError('échange invalide');
  const { host, user, assistant, observedAt } = input;
  if (!ALLOWED_HOSTS.includes(host)) throw new Error(`site non autorisé : ${String(host)}`);
  if (typeof user !== 'string' || typeof assistant !== 'string') throw new TypeError('texte attendu pour la question et la réponse');
  if (user.length > MAX_TEXT || assistant.length > MAX_TEXT) throw new RangeError(`texte trop long (plus de ${MAX_TEXT} caractères)`);
  if (user.trim() === '' || assistant.trim() === '') throw new Error('échange vide : rien à sceller');
  if (typeof observedAt !== 'string' || Number.isNaN(Date.parse(observedAt))) throw new TypeError('horodatage invalide');
  return { host, user, assistant, observedAt };
}

/**
 * Ajoute un échange au journal. Retourne un NOUVEAU tableau (le journal n'est jamais modifié sur place) et
 * `added: false` si l'échange est identique au dernier enregistrement (une même page redessinée ne crée pas de doublon).
 */
export async function appendExchange(journal, input) {
  const ex = validateExchange(input);
  const last = journal[journal.length - 1];
  if (last && last.host === ex.host && last.user === ex.user && last.assistant === ex.assistant) {
    return { journal, added: false };
  }
  const index = journal.length;
  const prev = last ? last.hash : GENESIS;
  const body = { index, ...ex };
  const hash = await sha256Hex(prev + canonical(body));
  return { journal: [...journal, { ...body, prev, hash }], added: true };
}

/**
 * Vérifie la chaîne. Retourne `{ ok: true, count, lastHash }` ou `{ ok: false, index, reason }` au premier défaut.
 */
export async function verifyJournal(journal) {
  if (!Array.isArray(journal)) return { ok: false, index: -1, reason: 'journal absent ou mal formé' };
  let prev = GENESIS;
  for (let i = 0; i < journal.length; i++) {
    const r = journal[i];
    if (r === null || typeof r !== 'object') return { ok: false, index: i, reason: 'enregistrement mal formé' };
    if (r.index !== i) return { ok: false, index: i, reason: 'rang incorrect (enregistrement déplacé, inséré ou supprimé)' };
    if (r.prev !== prev) return { ok: false, index: i, reason: 'lien avec le précédent rompu' };
    if (!ALLOWED_HOSTS.includes(r.host)) return { ok: false, index: i, reason: 'site non reconnu' };
    const expected = await sha256Hex(prev + canonical(bodyOf(r)));
    if (r.hash !== expected) return { ok: false, index: i, reason: 'contenu modifié' };
    prev = r.hash;
  }
  return { ok: true, count: journal.length, lastHash: prev };
}

/** Fichier d'export : le journal, plus le nombre d'enregistrements et le dernier hachage à conserver ailleurs. */
export function exportFile(journal, exportedAt) {
  return {
    format: FORMAT,
    exportedAt,
    count: journal.length,
    lastHash: journal.length ? journal[journal.length - 1].hash : GENESIS,
    exchanges: journal
  };
}
