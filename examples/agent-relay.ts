// Relais entre deux agents : ce qu'une chaîne vérifiée prouve, et ce qu'elle ne prouve PAS sans ancre externe.
// Lancer : npx tsx examples/agent-relay.ts
import { MARAgent, MARContentStore, marVerifyChain, marGenerateSigningKeys, marSignCheckpoint, marVerifyCheckpointSignature } from '../src/index.js';

// --- Alice travaille et scelle son état -------------------------------------------------------
const aliceStore = new MARContentStore();
const alice = new MARAgent({ onSeal: aliceStore.onSeal });
alice.addMessage('dossier', 'Le client demande un remboursement de 100 EUR.');
alice.addMessage('dossier', 'Décision d\'Alice : remboursement refusé (hors délai).');
const head = alice.createMemoryCheckpoint('dossier', 'décision');

// Alice transmet à Bob l'état (checkpoint + contenu). Bob ne fait pas confiance au canal : il vérifie.
const received = JSON.parse(JSON.stringify(aliceStore.exportState()));
const bobStore = new MARContentStore();
bobStore.importState(received); // revérifie preuves, racines Merkle, chaîne
console.log('1. Bob vérifie la chaîne reçue :', marVerifyChain(bobStore.headOf('dossier')!, bobStore.lookup));

// --- Ce que cela NE prouve PAS : un tiers peut fabriquer une chaîne cohérente de toutes pièces --------
const mallory = new MARContentStore();
const m = new MARAgent({ onSeal: mallory.onSeal });
m.addMessage('dossier', 'Le client demande un remboursement de 100 EUR.');
m.addMessage('dossier', 'Décision d\'Alice : remboursement ACCEPTÉ.'); // faux
const forged = m.createMemoryCheckpoint('dossier', 'décision');
console.log('2. Chaîne falsifiée, vérifiée seule :', marVerifyChain(forged, mallory.lookup), '<- cohérente donc « valide » : la chaîne seule ne prouve ni l\'auteur ni la véracité');

// --- Ce qui le prouve : une ancre externe (empreinte publiée par un canal de confiance, ou signature) -------
const anchor = head.hash; // ici : une variable ; en vrai : un registre, un horodatage tiers, un autre canal
console.log('3. Ancre externe — chaîne d\'Alice :', bobStore.headOf('dossier')!.hash === anchor, '| chaîne falsifiée :', forged.hash === anchor);

const keys = marGenerateSigningKeys(); // Bob connaît la clé publique d'Alice par un autre canal
const sig = marSignCheckpoint(head, keys.privateKey);
console.log('4. Signature Ed25519 — Alice :', marVerifyCheckpointSignature(head, sig, keys.publicKey), '| falsifiée :', marVerifyCheckpointSignature(forged, sig, keys.publicKey));
