// Point d'entrée exécuté PAR le Node embarqué (plugin @capawesome/capacitor-nodejs, Node.js 24.5). Il relie le canal du plugin au gestionnaire.
// NON VALIDÉ sur un appareil. Canal : `channel.on('nom', (...args) => …)` selon la documentation du plugin ; payloadOf accepte aussi la forme tableau.
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as sdk from 'mar-protocol';
import { createHandler } from './handler.mjs';

const require = createRequire(import.meta.url);
const { app, channel } = require('bridge'); // fourni par @capawesome/capacitor-nodejs
// Données dans le dossier persistant de l'app : le dossier du projet Node peut être remplacé à une mise à jour.
const dataDir = path.join(app.datadir(), 'mar');
// Modèle sémantique embarqué (copié à côté de ce fichier par prepare-node). Absent : la recherche sémantique reste indisponible, sans erreur.
const modelDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'models', 'multilingual-e5-small');
const handle = createHandler(sdk, dataDir, { modelDir, emit: (event, data) => channel.post(event, data) });

// Selon la version du plugin, la valeur arrive seule ou dans un tableau à un élément : même règle que nodejsChannel côté JavaScript.
const payloadOf = (args) => { let v = args.length === 1 ? args[0] : args; while (Array.isArray(v) && v.length === 1) v = v[0]; return v; };

// Erreur non rattrapée dans le moteur : envoyée à la page (journal, événement « mar:error ») au lieu de disparaître dans logcat.
// Le moteur reste en vie après l'envoi : l'erreur est visible dans le journal, pas masquée.
const relayError = (kind) => (e) => channel.post('mar:error', { kind, message: String(e?.message ?? e).slice(0, 500) });
process.on('uncaughtException', relayError('uncaughtException'));
process.on('unhandledRejection', relayError('unhandledRejection'));

channel.on('mar:req', async (...args) => {
  const req = payloadOf(args);
  let reply;
  try {
    reply = await handle(req);
  } catch (e) {
    // Une requête qui échoue doit toujours recevoir une réponse : sans elle, la page attend 60 s.
    reply = { id: req?.id, ok: false, error: `erreur interne : ${e?.message ?? e}` };
  }
  channel.post('mar:res', reply);
});
channel.post('mar:ready', { node: process.versions.node });
