/** Badge de la valise .mar : vert « Mémoire Vérifiée », rouge « Fichier Altéré », gris tant qu'aucun fichier n'a été examiné. */
export interface VerifyResult { ok: boolean; error?: string; sessions?: number; messages?: number }
export interface Badge { color: 'green' | 'red' | 'gray'; label: string; detail: string }

export function memoryBadge(v: VerifyResult | null): Badge {
  if (v === null) return { color: 'gray', label: 'Aucun fichier', detail: 'Importez ou exportez un fichier .mar pour le vérifier.' };
  if (v.ok) return { color: 'green', label: 'Mémoire Vérifiée', detail: `${v.sessions ?? 0} session(s), ${v.messages ?? 0} message(s) : chaînes de hachage recalculées et cohérentes. Cela prouve la cohérence interne, pas l'auteur (voir la signature).` };
  return { color: 'red', label: 'Fichier Altéré', detail: v.error ?? 'la vérification a échoué' };
}
