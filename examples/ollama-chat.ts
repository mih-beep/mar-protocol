// Conversation avec Ollama, mémoire MAR : chaque tour est scellé, la session survit aux redémarrages et
// l'historique est revérifié avant d'être renvoyé au modèle.
//
//   Avec Ollama (ollama serve, puis ollama pull llama3.2) :
//     npx tsx examples/ollama-chat.ts "Mon code de test est 4242." "Quel est mon code ?"
//     npx tsx examples/ollama-chat.ts --window-size=8000 "Bonjour"   (fenêtre active en tokens ; défaut 4000)
//     OLLAMA_MODEL=mistral OLLAMA_URL=http://localhost:11434 npx tsx examples/ollama-chat.ts "Bonjour"
//   Sans Ollama (faux serveur local, pour essayer la plomberie) :
//     npx tsx examples/ollama-chat.ts --fake "Bonjour" "Encore moi"
//
// Relancez la même commande : la conversation reprend (fichier ./data/ollama-session.json, ignoré par git).
// Effacer la session : supprimer ce fichier.
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { MAROllama, MARContentStore, MARStorage } from '../src/index.js';

const args = process.argv.slice(2);
const fake = args.includes('--fake');
const windowFlag = args.find((a) => a.startsWith('--window-size='));
const prompts = args.filter((a) => a !== '--fake' && !a.startsWith('--window-size='));
if (prompts.length === 0) {
  console.error('Usage : npx tsx examples/ollama-chat.ts [--fake] "message 1" "message 2" ...');
  process.exit(2);
}

// Faux Ollama : répond en comptant ce qu'il reçoit. N'est lancé qu'avec --fake.
let fakeServer: http.Server | undefined;
let baseUrl = process.env.OLLAMA_URL ?? 'http://localhost:11434';
if (fake) {
  fakeServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const msgs = JSON.parse(body).messages as { role: string; content: string }[];
      const last = msgs[msgs.length - 1].content;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: { role: 'assistant', content: `(faux Ollama) ${msgs.length} message(s) reçu(s), dernier : « ${last.slice(0, 40)} »` }, prompt_eval_count: msgs.length * 8, eval_count: 12 }));
    });
  });
  await new Promise<void>((r) => fakeServer!.listen(0, '127.0.0.1', () => r()));
  baseUrl = `http://127.0.0.1:${(fakeServer.address() as AddressInfo).port}`;
}

const storage = new MARStorage(process.env.MAR_FILE ?? './data/ollama-session.json');
const store = new MARContentStore();
const snap = await storage.load(); // lève si le fichier est corrompu : on ne reprend jamais un état douteux
if (snap) store.importState(snap);

const mar = new MAROllama({ model: process.env.OLLAMA_MODEL ?? 'llama3.2', baseUrl, store, windowSize: Number(windowFlag ? windowFlag.split('=')[1] : (process.env.MAR_WINDOW_SIZE ?? process.env.MAR_BUDGET ?? 4000)) });
console.log(`Historique repris et vérifié : ${mar.history('chat').length} message(s)${fake ? ' | moteur : faux Ollama local' : ` | Ollama : ${baseUrl}`}`);

try {
  for (const prompt of prompts) {
    const turn = await mar.chat('chat', prompt);
    await storage.save(mar.store.exportState());
    console.log(`\n> ${prompt}\n${turn.text}`);
    console.log(`  [checkpoint ${turn.checkpoint.depth} ${turn.checkpoint.hash.slice(0, 12)}… | contexte ${turn.contextMessages}/${turn.totalMessages} msg | prefill ${turn.promptTokens ?? '?'} tok]`);
  }
} catch (err) {
  console.error(`\nErreur : ${(err as Error).message}`);
  console.error('Rien n\'a été scellé pour le message en échec ; relancez quand Ollama répond.');
  process.exitCode = 1;
} finally {
  fakeServer?.close();
}
