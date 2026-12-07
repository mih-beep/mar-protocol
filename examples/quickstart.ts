// Démarrage rapide : une session, deux checkpoints, vérification de la chaîne.
// Lancer : npm run example
import { MARAgent, MARCheckpoint, marVerifyChain } from '../src/index.js';

// Le content store : le checkpoint prouve le contenu, il ne le contient pas.
const sealed = new Map<string, readonly string[]>();
const checkpoints = new Map<string, MARCheckpoint>();

const agent = new MARAgent({
  onSeal: (cp, messages) => {
    sealed.set(cp.hash, [...messages]);
    checkpoints.set(cp.hash, cp);
  },
});

agent.addMessage('session-1', 'Mon code de test est 4242.');
const first = agent.createMemoryCheckpoint('session-1', 'premier échange');

agent.addMessage('session-1', 'Quel est mon code ?');
const head = agent.createMemoryCheckpoint('session-1', 'question');

console.log('profondeur :', head.depth);
console.log('chaîne vérifiée :', marVerifyChain(head, (h) => checkpoints.get(h)));
console.log('contenu scellé au premier checkpoint :', sealed.get(first.hash));
