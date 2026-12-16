/** Contrôleur : relie les réglages au moteur. Aucun accès au DOM : testable tel quel. */
import type { MARBackend, ProxyStatus } from '../backend/types.js';
import { effectiveRag } from './rag.js';
import { loadSettings, saveSettings, setWindowIndex, startProblem, toProxyConfig, type AppSettings, type KeyValueStorage, type RagMode } from './settings.js';

export class Controller {
  settings: AppSettings;
  status: ProxyStatus = { running: false };
  constructor(readonly backend: MARBackend, private readonly storage: KeyValueStorage) { this.settings = loadSettings(storage); }

  private update(patch: Partial<AppSettings>): void { this.settings = { ...this.settings, ...patch }; saveSettings(this.storage, this.settings); this.settings = loadSettings(this.storage); }

  async refresh(): Promise<ProxyStatus> { try { this.status = await this.backend.proxyStatus(); } catch (e) { this.status = { running: false, error: (e as Error).message }; } return this.status; }

  /** Interrupteur ON/OFF. Renvoie l'état réel, pas l'état voulu : si le démarrage échoue, l'interrupteur retombe sur OFF. */
  async setProxy(on: boolean): Promise<ProxyStatus> {
    if (!on) { this.update({ proxyOn: false }); try { this.status = await this.backend.stopProxy(); } catch (e) { this.status = { running: false, error: (e as Error).message }; } return this.status; }
    const problem = startProblem(this.settings);
    if (problem) { this.update({ proxyOn: false }); return (this.status = { running: false, error: problem }); }
    const caps = await this.backend.capabilities().catch(() => null);
    const rag = effectiveRag(this.settings.rag, caps);
    try { this.status = await this.backend.startProxy({ ...toProxyConfig(this.settings), rag }); } catch (e) { this.status = { running: false, error: (e as Error).message }; }
    this.update({ proxyOn: this.status.running });
    return this.status;
  }
  setWindow(index: number): void { this.settings = setWindowIndex(this.settings, index); saveSettings(this.storage, this.settings); }
  setAuto(on: boolean): void { this.update({ autoWindow: on }); }
  setKvAccel(on: boolean): void { this.update({ kvAccel: on }); }
  setRag(mode: RagMode): void { this.update({ rag: mode }); }
  configure(patch: Partial<Pick<AppSettings, 'upstreamUrl' | 'model' | 'apiKey' | 'port' | 'npcEntityId'>>): void { this.update(patch); }
}
