/** La « valise » .mar : importer et exporter la mémoire, avec vérification et badge. Logique pure au-dessus d'un `MARBackend`. */
import type { MARBackend } from '../backend/types.js';
import { memoryBadge, type Badge, type VerifyResult } from './badge.js';

export interface ValiseResult { badge: Badge; verify: VerifyResult; imported?: { imported: number; messagesAdded: number }; bytes?: Uint8Array }

/** Import : on vérifie D'ABORD ; un fichier altéré n'est jamais importé. */
export async function importValise(backend: MARBackend, bytes: Uint8Array): Promise<ValiseResult> {
  let verify: VerifyResult;
  try { verify = await backend.verifyMar(bytes); } catch (e) { verify = { ok: false, error: (e as Error).message }; }
  if (!verify.ok) return { badge: memoryBadge(verify), verify };
  try { const imported = await backend.importMar(bytes); return { badge: memoryBadge(verify), verify, imported }; }
  catch (e) { const v = { ok: false, error: (e as Error).message }; return { badge: memoryBadge(v), verify: v }; }
}

/** Export : le fichier produit est revérifié avant d'être remis (un export qui ne se vérifie pas n'est pas proposé). */
export async function exportValise(backend: MARBackend): Promise<ValiseResult> {
  let bytes: Uint8Array;
  try { bytes = await backend.exportMar(); } catch (e) { const v = { ok: false, error: (e as Error).message }; return { badge: memoryBadge(v), verify: v }; }
  let verify: VerifyResult;
  try { verify = await backend.verifyMar(bytes); } catch (e) { verify = { ok: false, error: (e as Error).message }; }
  return verify.ok ? { badge: memoryBadge(verify), verify, bytes } : { badge: memoryBadge(verify), verify };
}
