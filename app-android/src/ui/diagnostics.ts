/**
 * Vues de diagnostic : journal du moteur (tous les modes), diagnostic moteur (mode expert), carte d'erreur quand le moteur ne démarre pas.
 * Chaque vue reçoit une fonction « retour » : pas de navigation par URL, l'app reste une page.
 */
import { copyText, h } from './dom.js';
import { Journal, diagnosticText, errorReport, formatLine } from '../logic/journal.js';

const note = (text: string): HTMLElement => h('p', { class: 'note' }, text);

/** Journal : les 20 derniers événements du moteur et les 10 dernières erreurs de la page, en direct. */
export function journalView(journal: Journal, back: () => void): HTMLElement {
  const engine = h('pre', { class: 'log' });
  const pageErrors = h('pre', { class: 'log' });
  const feedback = note('');
  const paint = () => {
    const ev = journal.events.list().map(formatLine);
    engine.textContent = ev.length ? ev.join('\n') : '(aucun événement pour le moment)';
    const je = journal.jsErrors.list().map(formatLine);
    pageErrors.textContent = je.length ? je.join('\n') : '(aucune erreur de page)';
  };
  paint();
  const unsubscribe = journal.subscribe(paint);

  const copy = h('button', { class: 'primary' }, 'Copier les logs');
  copy.addEventListener('click', async () => {
    feedback.textContent = (await copyText(journal.text())) ? 'Copié dans le presse-papiers.' : 'Copie impossible : sélectionnez le texte ci-dessus.';
  });
  const backBtn = h('button', {}, '← Retour');
  backBtn.addEventListener('click', () => { unsubscribe(); back(); });

  return h('section', {},
    h('h2', {}, 'Journal du moteur'),
    note("Aucune clé ni contenu de message n'apparaît ici : seulement les étapes, les statuts et les erreurs."),
    h('h3', {}, 'Moteur (20 derniers événements)'), engine,
    h('h3', {}, 'Erreurs de la page (10 dernières)'), pageErrors,
    h('div', { class: 'row' }, copy, backBtn), feedback);
}

/** Diagnostic moteur (mode expert) : état du démarrage, version du plugin si exposée, dossier du moteur, erreur brute. */
export function diagnosticView(journal: Journal, back: () => void): HTMLElement {
  const feedback = note('');
  const copy = h('button', { class: 'primary' }, 'Copier le diagnostic');
  copy.addEventListener('click', async () => {
    feedback.textContent = (await copyText(diagnosticText(journal.diagnostic()))) ? 'Diagnostic copié.' : 'Copie impossible : sélectionnez le texte ci-dessus.';
  });
  const backBtn = h('button', {}, '← Retour');
  backBtn.addEventListener('click', back);
  return h('section', {},
    h('h2', {}, 'Diagnostic moteur'),
    note('Mode expert. Relevé à l\'ouverture de cet écran.'),
    h('pre', { class: 'log' }, diagnosticText(journal.diagnostic())),
    h('div', { class: 'row' }, copy, backBtn), feedback);
}

/** Carte affichée à la place de l'app quand le moteur Node ne démarre pas. */
export function engineErrorView(message: string, journal: Journal, onLogs: () => void): HTMLElement {
  const feedback = note('');
  const logs = h('button', { class: 'primary' }, 'Voir les logs');
  logs.addEventListener('click', onLogs);
  const copy = h('button', {}, "Copier l'erreur");
  copy.addEventListener('click', async () => {
    feedback.textContent = (await copyText(errorReport(message, journal))) ? 'Erreur copiée : collez-la dans votre signalement.' : 'Copie impossible : ouvrez « Voir les logs » et sélectionnez le texte.';
  });
  return h('section', {},
    h('h2', {}, "Le moteur Node.js n'a pas démarré"),
    h('p', { class: 'err' }, message),
    note("Rien n'est envoyé automatiquement. Copiez l'erreur ou les logs si vous voulez les transmettre."),
    h('div', { class: 'row' }, logs, copy), feedback);
}
