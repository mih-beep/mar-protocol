/**
 * Mode « Auto-Intelligent » du curseur windowSize : une HEURISTIQUE qui PROPOSE une fenêtre selon la tâche. Elle n'impose rien :
 * un `windowSize` explicite (option, en-tête `x-mar-window`, réglage de session, curseur de l'app) l'emporte toujours.
 *
 * Signaux (aucun appel à un modèle, aucun envoi de données) : longueur de la demande, blocs de code, nombre de documents/passages
 * disponibles, mots-clés de tâche (analyse, comparaison, synthèse, audit… en français et en anglais), nombre d'étapes demandées.
 * Le score est une somme de points ; ce n'est pas une mesure de difficulté, seulement un indice raisonnable.
 */
export type MARTaskLevel = 'simple' | 'standard' | 'moyenne' | 'complexe' | 'expert';

export const MAR_AUTO_LEVELS: Record<MARTaskLevel, number> = { simple: 2000, standard: 4000, moyenne: 8000, complexe: 16000, expert: 32000 };

export interface MARAutoWindowInput {
  /** Texte de la demande de l'utilisateur. */
  text: string;
  /** Nombre de documents (bibliothèques) consultables par le RAG. */
  documents?: number;
  /** Nombre de messages déjà en mémoire pour cette session. */
  history?: number;
  /** La demande joint des médias (images, fichiers). */
  media?: boolean;
}
export interface MARAutoWindowSuggestion { level: MARTaskLevel; windowSize: number; score: number; reasons: string[] }

const EXPERT = /\b(audit(er)?|exhaustif|exhaustive|rigoureu|démontr|prouve|proof|refactor|architecture|migration|due diligence|thoroughly|in depth|en profondeur|end[- ]to[- ]end)\w*/i;
const COMPLEX = /\b(analys|compar|synth[eè]se|résume|resume|summari[sz]e|explique|explain|détaill|detail|planifi|plan|évalu|evaluat|débogu|debug|optimi|rédige|write|traduis|translate)\w*/i;
const STEPS = /(?:^|\n)\s*(?:\d+[.)]|[-*•])\s+\S/g;

export function marSuggestWindow(input: MARAutoWindowInput): MARAutoWindowSuggestion {
  const text = typeof input.text === 'string' ? input.text : '';
  const reasons: string[] = [];
  let score = 0;
  const add = (n: number, why: string): void => { score += n; reasons.push(`${why} (+${n})`); };
  const chars = text.length;
  if (chars > 4000) add(3, 'demande très longue'); else if (chars > 1200) add(2, 'demande longue'); else if (chars > 300) add(1, 'demande de taille moyenne');
  const fences = (text.match(/```/g) ?? []).length / 2;
  if (fences >= 1) add(Math.min(3, Math.ceil(fences)), 'blocs de code');
  const steps = (text.match(STEPS) ?? []).length;
  if (steps >= 5) add(2, 'plusieurs étapes demandées'); else if (steps >= 3) add(1, 'quelques étapes demandées');
  if (EXPERT.test(text)) add(3, 'mot-clé de tâche experte');
  else if (COMPLEX.test(text)) add(2, 'mot-clé de tâche analytique');
  if ((input.documents ?? 0) >= 5) add(2, 'nombreux documents consultables'); else if ((input.documents ?? 0) >= 1) add(1, 'documents consultables');
  if ((input.history ?? 0) >= 200) add(1, 'longue conversation');
  if (input.media) add(1, 'média joint');
  let level: MARTaskLevel = 'standard';
  if (score === 0 && chars <= 160 && !(input.documents)) level = 'simple';
  else if (score <= 1) level = 'standard';
  else if (score <= 3) level = 'moyenne';
  else if (score <= 6) level = 'complexe';
  else level = 'expert';
  if (reasons.length === 0) reasons.push(level === 'simple' ? 'question courte, sans document' : 'aucun signal particulier');
  return { level, windowSize: MAR_AUTO_LEVELS[level], score, reasons };
}
