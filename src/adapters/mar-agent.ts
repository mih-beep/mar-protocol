import { marHash, marIsHash, marMerkleRoot, marCreateCheckpoint, marVerifyCheckpoint, marVerifyChain, MARCheckpoint } from '../mar-core.js';

export interface MARAgentOptions {
  /**
   * Empreinte du modèle, transmise à titre informatif. Elle n'entre ni dans l'identité d'un checkpoint
   * ni dans sa vérification : un checkpoint n'est donc PAS lié cryptographiquement à un modèle.
   */
  modelFingerprint?: string;
  /**
   * Appelé AVANT la libération des messages. Un checkpoint ne contient que la PREUVE (Merkle),
   * pas le contenu : sans ce rappel (content store disque), le texte scellé est irrécupérable.
   * Si le rappel lève une exception ou rejette sa Promise, rien n'est libéré.
   * Un rappel qui renvoie une Promise doit être utilisé avec `createMemoryCheckpointAsync` : le scellement
   * synchrone le refuse à l'exécution. Le type reste `void` pour ne pas casser les rappels existants.
   */
  onSeal?: (checkpoint: MARCheckpoint, messages: readonly string[]) => void;
}

/** Message non scellé. Le numéro d'ordre identifie le message : un scellement ne prend que ceux qu'il a vus à l'appel. */
interface PendingMessage {
  seq: number;
  text: string;
}

interface AgentTab {
  messages: PendingMessage[]; // messages non scellés, dans l'ordre d'arrivée
  nextSeq: number;
  head: MARCheckpoint | null; // RAM bornée : seul le dernier checkpoint est gardé (la chaîne vit sur disque)
  link: string | null;        // Tête parente à inscrire dans la genèse de cet onglet (en attente du premier checkpoint)
  queue: Promise<void>;       // File des scellements asynchrones : un seul à la fois par onglet
  sealing: number;            // Scellements asynchrones en cours ou en file
}

function emptyTab(): AgentTab {
  return { messages: [], nextSeq: 0, head: null, link: null, queue: Promise.resolve(), sealing: 0 };
}

function isThenable(value: unknown): boolean {
  return typeof value === 'object' && value !== null && typeof (value as { then?: unknown }).then === 'function';
}

export class MARAgent {
  private tabs = new Map<string, AgentTab>();
  private options: MARAgentOptions;

  constructor(options: MARAgentOptions = {}) {
    this.options = options;
  }

  private getOrCreateTab(tabId: string): AgentTab {
    let tab = this.tabs.get(tabId);
    if (!tab) {
      tab = emptyTab();
      this.tabs.set(tabId, tab);
    }
    return tab;
  }

  private assertIdle(tabId: string, tab: AgentTab): void {
    if (tab.sealing > 0) throw new Error(`[MAR-Agent] Scellement asynchrone en cours sur l'onglet ${tabId}`);
  }

  /** Checkpoint des messages `texts`, à partir de la tête courante. Ne modifie rien. */
  private buildCheckpoint(tabId: string, tab: AgentTab, texts: readonly string[], humanSummary: string): MARCheckpoint {
    const root = marMerkleRoot(texts.map((msg) => marHash(msg)));
    // La liaison ne s'applique qu'à la genèse de l'onglet : après le premier checkpoint, elle n'a plus d'effet.
    const parentSessionHash = tab.head === null && tab.link !== null ? tab.link : undefined;
    return marCreateCheckpoint(
      tabId,
      tab.head ? tab.head.depth + 1 : 0,
      tab.head ? tab.head.hash : null,
      root,
      humanSummary,
      parentSessionHash
    );
  }

  /** Avance la tête et libère les messages dont le numéro d'ordre est ≤ `cutoff`. Les autres restent en attente. */
  private commit(tab: AgentTab, cp: MARCheckpoint, cutoff: number): void {
    tab.head = cp;
    tab.messages = tab.messages.filter((m) => m.seq > cutoff);
    tab.link = null;
  }

  public addMessage(tabId: string, message: string) {
    const tab = this.getOrCreateTab(tabId);
    tab.messages.push({ seq: tab.nextSeq++, text: message });
  }

  /**
   * Scellement synchrone. Si le rappel `onSeal` renvoie une Promise, l'appel échoue sans avancer la tête
   * ni libérer de message : utilisez `createMemoryCheckpointAsync`.
   */
  public createMemoryCheckpoint(tabId: string, humanSummary: string): MARCheckpoint {
    const tab = this.getOrCreateTab(tabId);
    this.assertIdle(tabId, tab);
    if (tab.messages.length === 0) throw new Error(`[MAR-Agent] Rien à sceller sur l'onglet ${tabId}`);

    const cutoff = tab.nextSeq - 1;
    const texts = tab.messages.map((m) => m.text);
    const cp = this.buildCheckpoint(tabId, tab, texts, humanSummary);
    const outcome: unknown = this.options.onSeal?.(cp, Object.freeze(texts.slice()));
    if (isThenable(outcome)) {
      Promise.resolve(outcome).catch(() => undefined); // l'erreur est signalée ci-dessous, pas en rejet non géré
      throw new Error(`[MAR-Agent] onSeal est asynchrone : utilisez createMemoryCheckpointAsync (rien n'a été libéré sur ${tabId})`);
    }
    this.commit(tab, cp, cutoff);
    return cp;
  }

  /**
   * Scellement asynchrone. Il prend les messages ajoutés AVANT son appel (les suivants sont pour le scellement suivant).
   * La tête n'avance et les messages ne sont libérés qu'après le succès de `onSeal`. Les scellements d'un même
   * onglet sont sérialisés. En cas d'échec, rien n'est modifié : les messages restent en attente.
   */
  public createMemoryCheckpointAsync(tabId: string, humanSummary: string): Promise<MARCheckpoint> {
    const tab = this.getOrCreateTab(tabId);
    tab.sealing++;
    const cutoff = tab.nextSeq - 1;
    const run = tab.queue.then(async () => {
      const batch = tab.messages.filter((m) => m.seq <= cutoff);
      if (batch.length === 0) throw new Error(`[MAR-Agent] Rien à sceller sur l'onglet ${tabId}`);
      const texts = batch.map((m) => m.text);
      const cp = this.buildCheckpoint(tabId, tab, texts, humanSummary);
      await this.options.onSeal?.(cp, Object.freeze(texts));
      this.commit(tab, cp, cutoff);
      return cp;
    });
    tab.queue = run.then(() => undefined, () => undefined);
    return run.finally(() => {
      tab.sealing--;
    });
  }

  /** Lie la session de l'onglet à la tête d'une autre session. Seul le PREMIER checkpoint de l'onglet porte la liaison. */
  public linkSession(tabId: string, parentSessionHash: string): void {
    if (!marIsHash(parentSessionHash)) throw new Error('[MAR-Agent] Empreinte de session parente invalide');
    const tab = this.getOrCreateTab(tabId);
    this.assertIdle(tabId, tab);
    if (tab.head !== null) throw new Error(`[MAR-Agent] L'onglet ${tabId} a déjà un checkpoint : la liaison ne s'applique qu'à la genèse`);
    if (tab.link !== null) throw new Error(`[MAR-Agent] L'onglet ${tabId} est déjà lié`);
    tab.link = parentSessionHash;
  }

  public getHead(tabId: string): MARCheckpoint | null {
    return this.tabs.get(tabId)?.head ?? null;
  }

  public openTabCount(): number {
    return this.tabs.size;
  }

  /**
   * Réhydrate un onglet depuis le disque. Si `lookup` est fourni, toute la chaîne head -> genèse est vérifiée,
   * y compris les liaisons inter-session. Refusé si l'onglet a des messages non scellés ou un scellement en cours.
   */
  public restoreTab(tabId: string, head: MARCheckpoint, lookup?: (hash: string) => MARCheckpoint | undefined): void {
    const existing = this.tabs.get(tabId);
    if (existing) {
      this.assertIdle(tabId, existing);
      if (existing.messages.length > 0) {
        throw new Error(`[MAR-Agent] ${existing.messages.length} message(s) non scellé(s) sur ${tabId} : restauration refusée`);
      }
    }
    if (head.sessionId !== tabId) throw new Error(`[MAR-Agent] Checkpoint d'une autre session : ${head.sessionId}`);
    const ok = lookup ? marVerifyChain(head, lookup) : marVerifyCheckpoint(head);
    if (!ok) throw new Error(`[MAR-Agent] ALERTE INTEGRITÉ : checkpoint corrompu pour l'onglet ${tabId}`);
    this.tabs.set(tabId, { ...emptyTab(), head });
  }

  /** Évince l'onglet de la RAM. Refuse s'il reste des messages non scellés ou un scellement en cours. */
  public closeTab(tabId: string, options: { discardPending?: boolean } = {}): MARCheckpoint | null {
    const tab = this.tabs.get(tabId);
    if (!tab) return null;
    this.assertIdle(tabId, tab);
    if (tab.messages.length > 0 && !options.discardPending) {
      throw new Error(`[MAR-Agent] ${tab.messages.length} message(s) non scellé(s) sur ${tabId} : créez un checkpoint ou passez discardPending`);
    }
    this.tabs.delete(tabId);
    return tab.head;
  }
}
