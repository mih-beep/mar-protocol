/**
 * Démo régulée : « prouve-moi l'état à l'étape 47 ».
 * Dossier de 60 étapes -> sauvegarde en mode régulé (HMAC + ancrage) -> état exact à l'étape 47 ->
 * preuve d'un message précis -> dossier de preuve signé, vérifié par un tiers -> même dossier altéré, refusé.
 *   npm run example:regulated
 */
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  MARAgent, MARContentStore, MARRegulatedStorage, MARAnchorLog, marStateAt, marProveMessageAt, marVerifyMessageProof,
  marGenerateSigningKeys, marSignCheckpoint, marBuildProofBundle, marVerifyProofBundle, marKeyFingerprint
} from '../src/index.js';

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-demo-'));
const store = new MARContentStore();
const agent = new MARAgent({ onSeal: store.onSeal });
for (let i = 1; i <= 60; i++) {
  agent.addMessage('dossier-42', `Étape ${i} : décision ${i} consignée dans le dossier.`);
  agent.createMemoryCheckpoint('dossier-42', `étape ${i}`);
}

// 1. Sauvegarde régulée : clé obligatoire, relecture de contrôle, ancrage de l'empreinte
const anchors = new MARAnchorLog(path.join(dir, 'anchors.jsonl'));
const reg = new MARRegulatedStorage(path.join(dir, 'dossier.json'), { hmacKey: 'cle-de-demo-'.padEnd(32, '0'), anchor: anchors });
const saved = await reg.save(store.exportState());
console.log('Sauvegarde ancrée :', saved.receipt?.anchoredAt, '| empreinte', saved.contentHash.slice(0, 16) + '…');

// 2. L'état exact à l'étape 47 (depth 46)
const at47 = marStateAt(store, 'dossier-42', { depth: 46 });
console.log(`État à l'étape 47 : ${at47.messages.length} messages, dernier = « ${at47.messages.at(-1)} »`);

// 3. Preuve qu'un message précis y figure (sans révéler le reste)
const p = marProveMessageAt(store, 'dossier-42', { depth: 46 }, 0);
console.log('Preuve du message de l\'étape 47 vérifiée :', marVerifyMessageProof(p.message, p.proof, p.checkpoint));

// 4. Dossier de preuve signé, remis à un tiers (aucun contenu de message dedans)
const keys = marGenerateSigningKeys();
const bundle = marBuildProofBundle(store, 'dossier-42', { signature: marSignCheckpoint(store.headOf('dossier-42')!, keys.privateKey), anchor: saved.receipt });
console.log('Clé publique de confiance :', marKeyFingerprint(keys.publicKey).slice(0, 16) + '…');
console.log('Le tiers vérifie le dossier :', marVerifyProofBundle(bundle, { trustedPublicKey: keys.publicKey }));

// 5. Un seul champ modifié : refusé
const tampered = JSON.parse(JSON.stringify(bundle));
tampered.chain[10].summary = 'étape falsifiée';
console.log('Dossier altéré :', marVerifyProofBundle(tampered, { trustedPublicKey: keys.publicKey }).reasons);
await fs.rm(dir, { recursive: true });
