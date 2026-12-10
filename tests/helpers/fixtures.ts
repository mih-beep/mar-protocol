import { MARAgent, MARContentStore } from '../../src/index.js';

/** Store rempli par un agent : `steps` checkpoints d'un message chacun ("m0", "m1"...). */
export function buildStore(steps: number, tabId = 'tab'): { store: MARContentStore; agent: MARAgent; texts: string[] } {
  const store = new MARContentStore();
  const agent = new MARAgent({ onSeal: store.onSeal });
  const texts: string[] = [];
  for (let i = 0; i < steps; i++) {
    const t = `m${i}`;
    texts.push(t);
    agent.addMessage(tabId, t);
    agent.createMemoryCheckpoint(tabId, `étape ${i + 1}`);
  }
  return { store, agent, texts };
}
