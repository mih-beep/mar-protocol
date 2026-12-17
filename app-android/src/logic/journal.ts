/**
 * Journal du moteur embarqué : événements du canal Node, erreurs JavaScript de la page, état du démarrage.
 * Sert à diagnostiquer un échec sans outil de développement (boutons « Copier ») et journalise chaque ligne sur la console
 * avec le préfixe [MAR].
 *
 * Règle : aucune clé, aucune valeur de réglage, aucun contenu de requête ou de réponse n'entre dans le journal. Pour une réponse
 * du moteur, seuls l'identifiant et le statut sortent ; pour un message sans statut, seulement le nom de ses champs.
 * Logique pure : pas de DOM ni de Capacitor (testée hors Android). Ce fichier est importé par nodemobile.ts, donc aussi par les tests racine.
 */
import type { KeyValueStorage } from './settings.js';

export const MAR_PREFIX = '[MAR]';
export const EVENTS_MAX = 20;
export const JS_ERRORS_MAX = 10;
const LINE_MAX = 300;
const EXPERT_KEY = 'mar.expert';
/** Dossier du moteur, tel que déclaré dans capacitor.config.json (plugins.Nodejs.nodeDir, relatif à webDir). */
export const NODE_DIR = 'nodejs';

export type JournalType = 'start' | 'ready' | 'message' | 'error' | 'js-error' | 'info';
export interface JournalEntry { at: string; type: JournalType; content: string }

export type EngineState = 'non_demarre' | 'start_appele' | 'ready_recu' | 'erreur_start' | 'delai_depasse';
export const ENGINE_STATE_LABEL: Readonly<Record<EngineState, string>> = {
  non_demarre: 'non démarré',
  start_appele: 'start() appelé, « ready » pas encore reçu',
  ready_recu: '« ready » reçu',
  erreur_start: 'erreur à start()',
  delai_depasse: 'délai dépassé, « ready » jamais reçu'
};

export interface EngineDiagnostic {
  state: EngineState;
  pluginPresent: boolean;
  platform?: string;
  /** Version du plugin, seulement si le plugin l'expose. */
  pluginVersion?: string;
  /** Version de Node déclarée par le moteur (message mar:ready). */
  nodeVersion?: string;
  startError?: string;
  nodeDir: string;
}

/** Tampon circulaire : ne garde que les `max` derniers éléments. */
export class RingBuffer<T> {
  private items: T[] = [];
  constructor(private readonly max: number) {}
  push(item: T): void {
    this.items.push(item);
    if (this.items.length > this.max) this.items.splice(0, this.items.length - this.max);
  }
  list(): T[] { return [...this.items]; }
}

/** Une seule ligne, bornée : un message multi-lignes ou très long ne casse pas le journal. */
export function oneLine(text: string, max = LINE_MAX): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Masque les secrets connus (valeurs exactes) et les formes courantes de clés d'API. */
export function redact(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const s of secrets) if (s.length >= 4) out = out.split(s).join('[masqué]');
  return out.replace(/\bsk-[A-Za-z0-9_-]{8,}/g, 'sk-[masqué]').replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [masqué]');
}

/** Résumé d'un message du moteur, sans ses valeurs. */
export function summarizeMessage(eventName: string, payload: unknown): string {
  if (typeof payload !== 'object' || payload === null) return `${eventName} (${typeof payload})`;
  const p = payload as Record<string, unknown>;
  if (typeof p.ok === 'boolean') {
    const parts = [`id=${String(p.id ?? '?')}`, `ok=${p.ok}`];
    if (!p.ok && typeof p.error === 'string') parts.push(`erreur=${oneLine(p.error, 160)}`);
    return `${eventName} ${parts.join(' ')}`;
  }
  if (eventName === 'mar:ready' && typeof p.node === 'string') return `${eventName} node=${oneLine(p.node, 40)}`;
  if (eventName === 'mar:error') return `${eventName} ${String(p.kind ?? '?')} : ${oneLine(String(p.message ?? ''), 200)}`;
  const fields = Object.keys(p).slice(0, 8);
  return `${eventName} champs=${fields.length ? fields.join(',') : '(aucun)'}`;
}

/** Une ligne du journal : horodatage, type, contenu. */
export function formatLine(e: JournalEntry): string { return `${e.at} ${e.type} ${e.content}`; }
/** Ligne envoyée à la console : toujours préfixée par [MAR] (adb logcat | grep "[MAR]"). */
export function consoleLine(e: JournalEntry): string { return `${MAR_PREFIX} ${e.type}: ${e.content}`; }

export interface JournalOptions {
  clock?: () => Date;
  out?: (line: string) => void;
  secrets?: () => readonly string[];
}

export class Journal {
  readonly events = new RingBuffer<JournalEntry>(EVENTS_MAX);
  readonly jsErrors = new RingBuffer<JournalEntry>(JS_ERRORS_MAX);
  private engine: EngineDiagnostic = { state: 'non_demarre', pluginPresent: false, nodeDir: NODE_DIR };
  private readonly listeners = new Set<() => void>();
  private readonly clock: () => Date;
  private readonly out: (line: string) => void;
  private readonly secrets: () => readonly string[];

  constructor(opts: JournalOptions = {}) {
    this.clock = opts.clock ?? (() => new Date());
    this.out = opts.out ?? ((line) => console.log(line));
    this.secrets = opts.secrets ?? (() => []);
  }

  /** Copie de l'état du moteur. */
  diagnostic(): Readonly<EngineDiagnostic> { return { ...this.engine }; }

  /** Abonnement à chaque changement (affichage en direct). Renvoie la fonction de désabonnement. */
  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  /** Ajoute une ligne (au moteur par défaut, aux erreurs de la page avec `bucket` = 'js'), la journalise sur la console et prévient les abonnés. */
  add(type: JournalType, content: string, bucket: 'events' | 'js' = 'events'): JournalEntry {
    const entry: JournalEntry = { at: this.clock().toISOString(), type, content: this.scrub(content) };
    (bucket === 'js' ? this.jsErrors : this.events).push(entry);
    this.out(consoleLine(entry));
    this.notify();
    return entry;
  }

  setEngine(patch: Partial<EngineDiagnostic>): void {
    const safe = patch.startError !== undefined ? { ...patch, startError: this.scrub(patch.startError) } : patch;
    this.engine = { ...this.engine, ...safe };
    this.notify();
  }

  /** Texte masqué et sur une ligne, prêt à être journalisé ou copié. */
  scrub(text: string): string { return redact(oneLine(text), this.secrets()); }

  /** Toutes les lignes (moteur et erreurs de la page), dans l'ordre chronologique : une ligne par événement. */
  text(): string {
    return [...this.events.list(), ...this.jsErrors.list()]
      .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
      .map(formatLine)
      .join('\n');
  }

  private notify(): void { for (const fn of this.listeners) fn(); }
}

/** Diagnostic en clair, une information par ligne. */
export function diagnosticText(d: Readonly<EngineDiagnostic>): string {
  return [
    `État du moteur : ${ENGINE_STATE_LABEL[d.state]}`,
    `Plugin Nodejs présent : ${d.pluginPresent ? 'oui' : 'non'}`,
    `Plateforme : ${d.platform ?? 'inconnue'}`,
    `Version du plugin : ${d.pluginVersion ?? 'non exposée par le plugin'}`,
    `Dossier du moteur (nodeDir) : ${d.nodeDir}`,
    `Version de Node du moteur : ${d.nodeVersion ?? 'inconnue'}`,
    `Erreur à start() : ${d.startError ?? 'aucune'}`
  ].join('\n');
}

/** Rapport pour « Copier l'erreur » : message, diagnostic, vingt dernières lignes du journal. */
export function errorReport(message: string, journal: Journal): string {
  const tail = journal.text().split('\n').slice(-20).join('\n');
  return ["Le moteur Node.js n'a pas démarré.", `Message : ${journal.scrub(message)}`, '', diagnosticText(journal.diagnostic()), '', 'Journal (fin) :', tail || '(vide)'].join('\n');
}

/** Mode expert (affiche le diagnostic moteur). Stocké localement, hors des réglages du proxy. */
export function isExpert(storage: KeyValueStorage): boolean { try { return storage.getItem(EXPERT_KEY) === '1'; } catch { return false; } }
export function setExpert(storage: KeyValueStorage, on: boolean): void { storage.setItem(EXPERT_KEY, on ? '1' : '0'); }

/** Cible d'événements minimale (window dans l'app, faux objet dans les tests). */
export interface EventTargetLike { addEventListener(type: string, listener: (ev: unknown) => void): void }

/** Enregistre les erreurs JavaScript non rattrapées de la page dans le journal (les 10 dernières sont gardées). */
export function captureJsErrors(source: EventTargetLike, journal: Journal): void {
  source.addEventListener('error', (ev) => {
    const e = ev as { message?: unknown; filename?: unknown; lineno?: unknown };
    journal.add('js-error', `${String(e.message ?? 'erreur')} (${String(e.filename ?? '?')}:${String(e.lineno ?? '?')})`, 'js');
  });
  source.addEventListener('unhandledrejection', (ev) => {
    const reason = (ev as { reason?: unknown }).reason;
    journal.add('js-error', `promesse rejetée : ${reason instanceof Error ? reason.message : String(reason)}`, 'js');
  });
}
