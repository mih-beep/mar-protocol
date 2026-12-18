// Après la compilation : copie l'interface (app/public) à côté du serveur compilé, et déclare dist-server/ en modules ES.
// Sans ce marqueur, Node lirait les .js compilés comme du CommonJS et le serveur ne démarrerait pas.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(HERE, '..');
const from = path.resolve(APP_ROOT, '..', 'app', 'public');
const outDir = path.join(APP_ROOT, 'dist-server');
const to = path.join(outDir, 'app', 'public');

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'package.json'), `${JSON.stringify({ type: 'module' }, null, 2)}\n`);
fs.rmSync(to, { recursive: true, force: true });
fs.cpSync(from, to, { recursive: true });
console.log(`assets : ${path.relative(APP_ROOT, from)} -> ${path.relative(APP_ROOT, to)}`);
