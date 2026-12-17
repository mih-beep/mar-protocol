// Prépare le moteur Node embarqué dans www/nodejs/ : le plugin le lit à cet endroit (nodeDir « nodejs », relatif à webDir = www).
// Contenu : les fichiers de nodejs-project/, le SDK compilé (dist/) dans node_modules/mar-protocol/, et la dépendance d'exécution du SDK (diff) dans node_modules/diff/.
// Aucun appel à npm ici : les dépendances sont copiées depuis node_modules/ de la racine (installé par npm ci ou npm install).
// Prérequis : `npm run build` à la racine du dépôt (ce script le lance si dist/ manque).
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const app = path.resolve(here, '..'); const repo = path.resolve(app, '..');
if (!existsSync(path.join(repo, 'dist', 'index.js'))) execFileSync('npm', ['run', 'build'], { cwd: repo, stdio: 'inherit' });

const nodeSrc = path.join(app, 'nodejs-project');
const nodeRoot = path.join(app, 'www', 'nodejs');
rmSync(nodeRoot, { recursive: true, force: true });
mkdirSync(nodeRoot, { recursive: true });

// 1. Fichiers du moteur (sans les dossiers générés : le SDK est recopié ci-dessous).
const skip = new Set(['mar-protocol', 'node_modules']);
cpSync(nodeSrc, nodeRoot, { recursive: true, filter: (src) => !skip.has(path.basename(src)) });

// 2. Le SDK compilé, sous le nom « mar-protocol » que main.mjs importe.
const sdkDir = path.join(nodeRoot, 'node_modules', 'mar-protocol');
mkdirSync(sdkDir, { recursive: true });
cpSync(path.join(repo, 'dist'), path.join(sdkDir, 'dist'), { recursive: true });
const pkg = JSON.parse(readFileSync(path.join(repo, 'package.json'), 'utf8'));
writeFileSync(path.join(sdkDir, 'package.json'), JSON.stringify({ name: 'mar-protocol', version: pkg.version, type: 'module', main: 'dist/index.js', exports: { '.': './dist/index.js' } }, null, 2));

// 3. Dépendance d'exécution du SDK : mar-core.ts importe « diff ».
const diffDir = path.join(repo, 'node_modules', 'diff');
if (!existsSync(diffDir)) throw new Error('dépendance « diff » absente de node_modules à la racine : lancez « npm ci » à la racine du dépôt.');
cpSync(diffDir, path.join(nodeRoot, 'node_modules', 'diff'), { recursive: true });

console.log(`SDK ${pkg.version} et dépendances copiés dans www/nodejs/`);
