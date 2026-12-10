/**
 * Conversation avec un moteur d'inférence, mémoire MAR : chaque tour est scellé, sauvegardé, et la session
 * peut être reprise après arrêt avec vérification complète. La sélection du contexte est bornée.
 *
 *   MAR_ENGINE=mock   npm run example:chat -- "Bonjour" "Rappelle-moi ma première phrase"
 *   MAR_ENGINE=ollama MAR_MODEL=llama3.2 npm run example:chat -- "Bonjour"
 *   MAR_ENGINE=vllm   MAR_MODEL=<modèle> npm run example:chat -- "Bonjour"
 *   MAR_ENGINE=llamacpp npm run example:chat -- "Bonjour"
 *
 * Relancez la commande : la conversation reprend là où elle s'était arrêtée (fichier ./data/chat-session.json,
 * dossier ignoré par git). Option : MAR_HMAC_KEY (32 octets min.) active le mode régulé ; MAR_BUDGET (tokens, défaut 2000).
 */
import { MARAgent, MARContentStore, MARStorage, MARRegulatedStorage } from '../../src/index.js';
import { createEngine, type ChatMessage } from './engine.js';

const TAB = 'chat';
const FILE = process.env.MAR_FILE ?? './data/chat-session.json';
const budget = Number(process.env.MAR_BUDGET ?? 2000);
const prompts = process.argv.slice(2);
if (prompts.length === 0) throw new Error('Usage : npm run example:chat -- "message 1" "message 2" ...');

const engine = createEngine();
const key = process.env.MAR_HMAC_KEY;
const storage = key ? new MARRegulatedStorage(FILE, { hmacKey: key }) : new MARStorage(FILE);

// --- Reprise vérifiée -------------------------------------------------------------------------
const store = new MARContentStore();
const agent = new MARAgent({ onSeal: store.onSeal });
const snap = await storage.load(); // lève si le fichier est corrompu : on ne reprend jamais un état douteux
if (snap) {
  store.importState(snap);
  const head = store.headOf(TAB);
  if (head) agent.restoreTab(TAB, head, store.lookup);
}
const history = store.fullHistory(TAB); // relu et revérifié contre les racines Merkle
console.log(`Moteur : ${engine.name} | historique repris et vérifié : ${history.length} message(s)`);

/** Sélection bornée : les derniers messages qui tiennent dans le budget (estimation octets/4). */
function select(all: string[]): string[] {
  const out: string[] = [];
  let used = 0;
  for (let i = all.length - 1; i >= 0; i--) {
    const t = Math.ceil(Buffer.byteLength(all[i]) / 4);
    if (used + t > budget && out.length > 0) break;
    out.unshift(all[i]);
    used += t;
  }
  return out;
}
// Convention de cet exemple : les messages pairs sont de l'utilisateur, les impairs du modèle.
const toChat = (msgs: string[], offset: number): ChatMessage[] =>
  msgs.map((content, i) => ({ role: (offset + i) % 2 === 0 ? 'user' : 'assistant', content }));

for (const prompt of prompts) {
  const all = [...history];
  const ctx = select(all);
  const reply = await engine.chat([...toChat(ctx, all.length - ctx.length), { role: 'user', content: prompt }]);
  agent.addMessage(TAB, prompt);
  agent.addMessage(TAB, reply.text);
  history.push(prompt, reply.text);
  const cp = agent.createMemoryCheckpoint(TAB, prompt.slice(0, 60));
  await storage.save(store.exportState());
  console.log(`\n> ${prompt}\n${reply.text}`);
  console.log(`  [checkpoint ${cp.depth} ${cp.hash.slice(0, 12)}… | contexte ${ctx.length}/${all.length} msg | prefill ${reply.promptTokens ?? '?'} tok | TTFT ${reply.ttftMs?.toFixed(0) ?? '?'} ms | total ${reply.totalMs.toFixed(0)} ms]`);
}
