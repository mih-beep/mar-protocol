/**
 * Archive `.mar` : une session exportée dans un seul fichier JSON (chaîne de checkpoints + contenu scellé de chacun),
 * vérifiable HORS LIGNE, sans le store d'origine : `marVerifyArchive` rejoue chaque hash, chaque racine de Merkle et chaque
 * maillon de la chaîne dans un store vide. Utilisée par `mar verify` (CLI) et par l'application locale.
 *
 * Ce que la vérification prouve : le fichier est cohérent en interne (rien n'a été modifié, ajouté, retiré au milieu).
 * Ce qu'elle ne prouve pas seule : que c'est l'historique que vous avez réellement tenu. Quelqu'un qui réécrit tout depuis
 * le début produit une archive aussi cohérente. Pour le détecter, comparez la tête (`head`) à celle que vous avez notée
 * ailleurs (option `expectedHead`) ou ancrée (voir `MARAnchor`).
 */
import { MARContentStore } from './content-store.js';
import { decodeMessage } from './adapters/mar-ollama.js';
import { parentKeyOf, type MARStore } from './store.js';

export const MAR_ARCHIVE_FORMAT = 'MAR-EXPORT/1';
export const MAR_PROOF_FORMAT = 'MAR-PROOF/1';
const SESSION_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface MARArchive {
  format: typeof MAR_ARCHIVE_FORMAT;
  session: string;
  exportedAt: string;
  head: { hash: string; depth: number };
  messages: number;
  state: { headHash: null; checkpoints: Record<string, unknown>; pointers: Record<string, string>; patches: Record<string, string[]> };
}

export interface MARArchiveProof {
  format: typeof MAR_PROOF_FORMAT;
  session: string;
  exportedAt: string;
  head: { hash: string; depth: number };
  messages: number;
}

export type MARArchiveVerdict =
  | { ok: true; session: string; head: string; depth: number; messages: number; matchedExpectedHead: boolean }
  | { ok: false; error: string; head?: string; depth?: number; messages?: number };

/** Exporte une session. Refuse si la chaîne vivante ou un lot ne se vérifie plus : on n'exporte pas un état douteux. null : session absente. */
export function marExportArchive(store: MARStore, session: string): { archive: MARArchive; proof: MARArchiveProof } | null {
  const head = store.verifiedHead(session);
  if (!head) return null;
  const messages = store.fullHistory(session).length;
  const checkpoints: Record<string, unknown> = {};
  const patches: Record<string, string[]> = {};
  for (let cp: ReturnType<MARStore['lookup']> = head; cp; ) {
    checkpoints[cp.hash] = cp;
    patches[cp.hash] = [...(store.contentOf(cp.hash) ?? [])];
    const key = parentKeyOf(cp);
    cp = key === null ? undefined : store.lookup(key);
  }
  const exportedAt = new Date().toISOString();
  const h = { hash: head.hash, depth: head.depth };
  return {
    archive: { format: MAR_ARCHIVE_FORMAT, session, exportedAt, head: h, messages, state: { headHash: null, checkpoints, pointers: { [session]: head.hash }, patches } },
    proof: { format: MAR_PROOF_FORMAT, session, exportedAt, head: h, messages }
  };
}

/** Vérifie une archive `.mar` (texte JSON) dans un store vide. Ne lève jamais. */
export function marVerifyArchive(raw: string | Uint8Array, expectedHead?: string): MARArchiveVerdict {
  let doc: any;
  try { doc = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8')); } catch { return { ok: false, error: "ce n'est pas un fichier .mar (JSON illisible)" }; }
  if (!doc || doc.format !== MAR_ARCHIVE_FORMAT || typeof doc.session !== 'string' || !SESSION_RE.test(doc.session) || typeof doc.state !== 'object' || doc.state === null) {
    return { ok: false, error: "ce n'est pas une archive .mar de MAR (format inconnu)" };
  }
  try {
    const fresh = new MARContentStore();
    fresh.importState(doc.state);
    const head = fresh.headOf(doc.session);
    if (!head || Object.keys(doc.state.pointers).length !== 1) throw new Error('tête de session absente ou ambiguë');
    if (doc.head?.hash !== head.hash || doc.head?.depth !== head.depth) throw new Error('la tête annoncée ne correspond pas à la chaîne');
    const messages = fresh.fullHistory(doc.session).map(decodeMessage).length;
    if (expectedHead !== undefined && expectedHead !== head.hash) {
      return { ok: false, error: `cohérent en interne, mais la tête (${head.hash}) n'est pas celle attendue (${expectedHead}) : l'historique a pu être réécrit en entier`, head: head.hash, depth: head.depth, messages };
    }
    return { ok: true, session: doc.session, head: head.hash, depth: head.depth, messages, matchedExpectedHead: expectedHead !== undefined };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}
