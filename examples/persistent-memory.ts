// Mémoire persistante : une conversation reprend après trois redémarrages, puis un onglet est lié à un autre.
// Chaque « redémarrage » repart de zéro (nouveau store, nouvel agent) et ne retrouve que le fichier d'état.
// Modèle factice : le SDK ne contient aucun moteur d'inférence.
// Lancer : npx tsx examples/persistent-memory.ts
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { MARAgent, MARContentStore, MARStorage } from '../src/index.js';

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-persist-'));
const storage = new MARStorage(path.join(dir, 'memory.json'));

/** Démarre « un nouveau processus » : relit le fichier, vérifie tout, restaure les onglets demandés. */
async function boot(tabs: string[]) {
  const store = new MARContentStore();
  const agent = new MARAgent({ onSeal: store.onSeal });
  const snap = await storage.load();
  if (snap) store.importState(snap);
  for (const t of tabs) {
    const head = store.headOf(t);
    if (head) agent.restoreTab(t, head, store.lookup); // vérifie toute la chaîne
  }
  return { store, agent };
}
const dummyModel = (history: readonly string[]) => `Réponse factice (${history.length} messages repris)`;

const sentences = ['Mon code de test est 4242.', 'Je travaille sur le projet Aurora.', 'Quel est mon code, et sur quoi je travaille ?'];
for (const [i, sentence] of sentences.entries()) {
  const { store, agent } = await boot(['chat']); // redémarrage n°i (le premier part d'un fichier vide)
  const before = store.fullHistory('chat').length;
  agent.addMessage('chat', sentence);
  agent.addMessage('chat', dummyModel(store.fullHistory('chat')));
  agent.createMemoryCheckpoint('chat', sentence.slice(0, 40));
  await storage.save(store.exportState());
  console.log(`Démarrage ${i + 1} : ${before} messages repris, ${store.fullHistory('chat').length} après ce tour`);
}

// Liaison : un nouvel onglet descend de la tête exacte de « chat ». Rien n'est copié.
{
  const { store, agent } = await boot(['chat']);
  agent.linkSession('suite', agent.getHead('chat')!.hash);
  agent.addMessage('suite', 'Reprenons le projet Aurora.');
  agent.createMemoryCheckpoint('suite', 'suite du projet'); // la liaison est portée par ce premier checkpoint : on scelle tout de suite
  await storage.save(store.exportState());
}
const { store } = await boot(['chat', 'suite']);
console.log('Onglet lié, historique relu depuis le disque et revérifié :');
for (const m of store.fullHistory('suite')) console.log('  -', m);
await fs.rm(dir, { recursive: true });
