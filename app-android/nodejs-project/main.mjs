// Point d'entrée exécuté PAR le Node embarqué (plugin @capawesome/capacitor-nodejs, Node.js 24.5). Il relie le canal du plugin au gestionnaire.
// NON VALIDÉ sur un appareil : la correspondance des arguments de channel.on suit la documentation du plugin ; payloadOf accepte les deux formes possibles.
import { createRequire } from 'node:module';
import * as path from 'node:path';
import * as sdk from 'mar-protocol';
import { createHandler } from './handler.mjs';

const require = createRequire(import.meta.url);
const { app, channel } = require('bridge'); // fourni par @capawesome/capacitor-nodejs
// Données dans le dossier persistant de l'app : le dossier du projet Node peut être remplacé à une mise à jour.
const dataDir = path.join(app.datadir(), 'mar');
const handle = createHandler(sdk, dataDir);

// Selon la version du plugin, la valeur arrive seule ou dans un tableau à un élément : même règle que nodejsChannel côté JavaScript.
const payloadOf = (args) => { let v = args.length === 1 ? args[0] : args; while (Array.isArray(v) && v.length === 1) v = v[0]; return v; };

channel.on('mar:req', async (...args) => { channel.post('mar:res', await handle(payloadOf(args))); });
channel.post('mar:ready', { node: process.versions.node });
