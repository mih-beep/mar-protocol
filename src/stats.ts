/**
 * Statistiques « En chiffres » (F.3). Une ligne JSONL par tour et une ligne par retour 👍/👎, en ajout seul, un fichier par
 * mois (`stats-AAAA-MM.jsonl`, 0600). Une valeur absente rend le tour « incomplet » : rien n'est estimé en la déguisant en
 * mesure. Une estimation (ici, le comptage chars/4 de l'historique sans mémoire) est toujours marquée comme telle.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

/** Conversion mots : estimation grossière (≈ 0,75 mot par token). Affichée avec « ≈ ». */
export const WORDS_PER_TOKEN = 0.75;

export type BaselineMethod = 'tokenizer' | 'chars4' | null;
export type StatsRange = 'today' | 'week' | 'month' | 'all';
export const STATS_RANGES: readonly StatsRange[] = ['today', 'week', 'month', 'all'];

export interface MARStatsTour {
  kind: 'tour';
  /** Identifiant du tour : empreinte du checkpoint scellé (64 hexadécimaux). */
  id: string;
  ts: string;
  /** Tokens lus réellement par le moteur. null si le moteur ne les a pas renvoyés. */
  prefill: number | null;
  /** Tokens générés réellement par le moteur. null si absent. */
  decode: number | null;
  /** Tokens qu'il aurait fallu lire sans la mémoire (estimation). null si non calculable. */
  baseline: number | null;
  /** baseline − prefill, borné à 0. null si l'une des deux valeurs manque. */
  saved: number | null;
  baselineMethod: BaselineMethod;
  ttftMs: number;
  genMs: number;
  totalMs: number;
  /** false : la réponse a été reçue en bloc (non streamée), donc TTFT = total et genMs = 0. */
  streamed: boolean;
  verifications: { ok: number; fail: number };
  /** true quand une mesure réelle manque : le tour ne compte pas dans les totaux « complets ». */
  incomplete?: true;
}

export interface MARStatsFeedback {
  kind: 'feedback';
  tourId: string;
  vote: 'up' | 'down';
  ts: string;
}

/** Tour après jointure avec le dernier retour donné (le plus récent l'emporte). */
export type MARStatsTourView = MARStatsTour & { feedback?: 'up' | 'down' };

export interface MARStatsAggregate {
  turns: number;
  complete: number;
  incomplete: number;
  prefill: number;
  /** Totaux sur les tours où baseline et prefill sont tous deux connus : la comparaison est alors honnête. */
  comparedWithout: number;
  comparedWith: number;
  saved: number;
  /** saved / comparedWithout, entre 0 et 1 ; 0 quand rien n'est économisé. */
  savedRatio: number;
  savedWords: number;
  verifications: { ok: number; fail: number };
  feedback: { up: number; down: number; positiveRatio: number | null };
  baselineEstimated: boolean;
  totalMs: number;
  genMs: number;
  ttftMs: number;
}

export interface TourInput {
  id: string;
  ts: Date;
  prefill?: number | null;
  decode?: number | null;
  /** Caractères de tout l'historique tel qu'il serait envoyé sans mémoire. */
  historyChars: number;
  totalMs: number;
  /** Rapport du RAG : passages vérifiés, et passages rejetés (liste ou nombre). */
  rag?: { verified?: number; rejected?: number | unknown[] } | null;
}

/** Construit la ligne d'un tour à partir de ce que le moteur a réellement renvoyé. */
export function tourFromTurn(input: TourInput): MARStatsTour {
  const prefill = typeof input.prefill === 'number' && Number.isFinite(input.prefill) ? input.prefill : null;
  const decode = typeof input.decode === 'number' && Number.isFinite(input.decode) ? input.decode : null;
  const baseline = Math.ceil(Math.max(0, input.historyChars) / 4);
  const saved = prefill === null ? null : Math.max(0, baseline - prefill);
  const tour: MARStatsTour = {
    kind: 'tour',
    id: input.id,
    ts: input.ts.toISOString(),
    prefill,
    decode,
    baseline,
    saved,
    baselineMethod: 'chars4',
    ttftMs: Math.round(input.totalMs),
    genMs: 0,
    totalMs: Math.round(input.totalMs),
    streamed: false,
    verifications: { ok: input.rag?.verified ?? 0, fail: Array.isArray(input.rag?.rejected) ? input.rag!.rejected!.length : (input.rag?.rejected as number | undefined) ?? 0 },
  };
  if (prefill === null || decode === null) tour.incomplete = true;
  return tour;
}

function isTour(v: unknown): v is MARStatsTour {
  const t = v as MARStatsTour;
  return typeof t === 'object' && t !== null && t.kind === 'tour' && typeof t.id === 'string' && typeof t.ts === 'string'
    && typeof t.totalMs === 'number' && typeof t.verifications === 'object' && t.verifications !== null;
}

function isFeedback(v: unknown): v is MARStatsFeedback {
  const f = v as MARStatsFeedback;
  return typeof f === 'object' && f !== null && f.kind === 'feedback' && typeof f.tourId === 'string' && (f.vote === 'up' || f.vote === 'down') && typeof f.ts === 'string';
}

const FILE_RE = /^stats-\d{4}-\d{2}\.jsonl$/;

export class MARStatsLog {
  constructor(private readonly dir: string) {}

  private fileFor(ts: string): string {
    return path.join(this.dir, `stats-${ts.slice(0, 7)}.jsonl`);
  }

  /** Ajoute une ligne. Ne modifie jamais une ligne existante. Le fichier est créé en 0600. */
  append(record: MARStatsTour | MARStatsFeedback): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    fs.appendFileSync(this.fileFor(record.ts), JSON.stringify(record) + '\n', { mode: 0o600 });
  }

  /** Lit toutes les lignes valides. Une ligne corrompue est ignorée et comptée, sans jamais faire échouer la lecture. */
  readAll(): { tours: MARStatsTour[]; feedback: MARStatsFeedback[]; skipped: number } {
    const tours: MARStatsTour[] = [];
    const feedback: MARStatsFeedback[] = [];
    let skipped = 0;
    if (!fs.existsSync(this.dir)) return { tours, feedback, skipped };
    for (const name of fs.readdirSync(this.dir).filter((n) => FILE_RE.test(n)).sort()) {
      for (const line of fs.readFileSync(path.join(this.dir, name), 'utf8').split('\n')) {
        if (line.trim() === '') continue;
        let v: unknown;
        try { v = JSON.parse(line); } catch { skipped++; continue; }
        if (isTour(v)) tours.push(v);
        else if (isFeedback(v)) feedback.push(v);
        else skipped++;
      }
    }
    return { tours, feedback, skipped };
  }

  /** Tours avec leur dernier retour, filtrés par période. */
  views(range: StatsRange, now: Date = new Date()): { tours: MARStatsTourView[]; skipped: number } {
    const { tours, feedback, skipped } = this.readAll();
    const since = rangeStart(range, now).getTime();
    const last = new Map<string, 'up' | 'down'>();
    for (const f of feedback.sort((a, b) => a.ts.localeCompare(b.ts))) last.set(f.tourId, f.vote);
    const views = tours
      .filter((t) => Date.parse(t.ts) >= since)
      .map((t) => (last.has(t.id) ? { ...t, feedback: last.get(t.id)! } : { ...t }));
    return { tours: views, skipped };
  }

  /** Un tour par identifiant, avec son retour. */
  tour(id: string): MARStatsTourView | undefined {
    const { tours, feedback } = this.readAll();
    const t = tours.find((x) => x.id === id);
    if (!t) return undefined;
    const votes = feedback.filter((f) => f.tourId === id).sort((a, b) => a.ts.localeCompare(b.ts));
    return votes.length ? { ...t, feedback: votes[votes.length - 1].vote } : { ...t };
  }

  hasTour(id: string): boolean {
    return this.readAll().tours.some((t) => t.id === id);
  }
}

/** Début de période : aujourd'hui (minuit local), 7 jours, 30 jours, ou tout. */
export function rangeStart(range: StatsRange, now: Date): Date {
  if (range === 'all') return new Date(0);
  if (range === 'today') { const d = new Date(now); d.setHours(0, 0, 0, 0); return d; }
  const days = range === 'week' ? 7 : 30;
  return new Date(now.getTime() - days * 24 * 3600 * 1000);
}

/** Totaux d'une liste de tours. La somme est la somme exacte des lignes, sans arrondi intermédiaire. */
export function aggregate(tours: MARStatsTourView[]): MARStatsAggregate {
  const agg: MARStatsAggregate = {
    turns: tours.length, complete: 0, incomplete: 0, prefill: 0, comparedWithout: 0, comparedWith: 0, saved: 0,
    savedRatio: 0, savedWords: 0, verifications: { ok: 0, fail: 0 }, feedback: { up: 0, down: 0, positiveRatio: null },
    baselineEstimated: false, totalMs: 0, genMs: 0, ttftMs: 0,
  };
  for (const t of tours) {
    if (t.incomplete) agg.incomplete++; else agg.complete++;
    if (t.prefill !== null) agg.prefill += t.prefill;
    if (t.baseline !== null && t.prefill !== null) {
      agg.comparedWithout += t.baseline;
      agg.comparedWith += t.prefill;
    }
    if (t.saved !== null) agg.saved += t.saved;
    if (t.baselineMethod === 'chars4') agg.baselineEstimated = true;
    agg.verifications.ok += t.verifications.ok;
    agg.verifications.fail += t.verifications.fail;
    if (t.feedback === 'up') agg.feedback.up++;
    if (t.feedback === 'down') agg.feedback.down++;
    agg.totalMs += t.totalMs; agg.genMs += t.genMs; agg.ttftMs += t.ttftMs;
  }
  agg.savedRatio = agg.comparedWithout > 0 ? Math.min(1, Math.max(0, (agg.comparedWithout - agg.comparedWith) / agg.comparedWithout)) : 0;
  agg.savedWords = Math.round(agg.saved * WORDS_PER_TOKEN);
  const votes = agg.feedback.up + agg.feedback.down;
  agg.feedback.positiveRatio = votes > 0 ? agg.feedback.up / votes : null;
  return agg;
}
