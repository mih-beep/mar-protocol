// Point d'entrée exécuté PAR le Node embarqué (nodejs-mobile, via capacitor-nodejs). Il relie le canal du plugin au gestionnaire.
// NON VALIDÉ sur un appareil : le module `bridge` et ses événements suivent la documentation du plugin et peuvent varier avec sa version.
import { createRequire } from 'node:module';
import * as path from 'node:path';
import * as sdk from 'mar-protocol';
import { createHandler } from './handler.mjs';

const require = createRequire(import.meta.url);
const { channel } = require('bridge'); // fourni par capacitor-nodejs
const dataDir = path.join(process.env.DATADIR ?? process.cwd(), 'mar');
const handle = createHandler(sdk, dataDir);
channel.addListener('mar:req', async (req) => { channel.send('mar:res', await handle(req)); });
channel.send('mar:ready', { node: process.versions.node });
