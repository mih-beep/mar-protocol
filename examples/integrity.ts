// Intégrité : une altération du fichier d'état est détectée au rechargement ; la sauvegarde saine (.bak) prend le relais ;
// si les deux fichiers sont altérés, le chargement échoue. Modèle factice : le SDK ne contient aucun moteur d'inférence.
// Lancer : npx tsx examples/integrity.ts
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { MARAgent, MARContentStore, MARStorage, MARCorruptionError } from '../src/index.js';

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-integrity-'));
const file = path.join(dir, 'state.json');
const dummyModel = (history: readonly string[]) => `Réponse factice (${history.length} messages en mémoire)`;

const store = new MARContentStore();
const agent = new MARAgent({ onSeal: store.onSeal });
const storage = new MARStorage(file); // sauvegarde de secours activée par défaut

async function turn(user: string) {
  const reply = dummyModel(store.fullHistory('chat'));
  agent.addMessage('chat', user);
  agent.addMessage('chat', reply);
  agent.createMemoryCheckpoint('chat', user.slice(0, 40));
  await storage.save(store.exportState());
}
await turn('Mon code de test est 4242.');
await turn('Rappelle-moi mon code.'); // le .bak contient maintenant l'état après le premier tour

const load = async () => {
  const s = new MARStorage(file);
  const snap = await s.load();
  const st = new MARContentStore();
  st.importState(snap!);
  return { messages: st.fullHistory('chat').length, recoveredFromBackup: s.recoveredFromBackup };
};

console.log('1. Fichiers sains            :', await load());

await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replace('4242', '4243'));
console.log('2. Fichier principal altéré  :', await load(), '(état authentique du tour précédent)');

await fs.writeFile(file + '.bak', (await fs.readFile(file + '.bak', 'utf8')).replace('4242', '4243'));
try {
  await load();
  console.log('3. Les deux altérés          : NON DÉTECTÉ (ne devrait jamais arriver)');
  process.exitCode = 1;
} catch (err) {
  console.log('3. Les deux fichiers altérés :', err instanceof MARCorruptionError ? `refusé (${err.code})` : err);
}
await fs.rm(dir, { recursive: true });
