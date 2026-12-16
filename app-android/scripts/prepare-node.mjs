// Copie le SDK compilé (dist/) du dépôt dans nodejs-project/mar-protocol, puis dans le dossier que lit le plugin (android/…/nodejs).
// Prérequis : `npm run build` à la racine du dépôt (ou ce script le lance).
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const app = path.resolve(here, '..'); const repo = path.resolve(app, '..');
if (!existsSync(path.join(repo, 'dist', 'index.js'))) execFileSync('npm', ['run', 'build'], { cwd: repo, stdio: 'inherit' });
const dest = path.join(app, 'nodejs-project', 'mar-protocol');
rmSync(dest, { recursive: true, force: true }); mkdirSync(dest, { recursive: true });
cpSync(path.join(repo, 'dist'), path.join(dest, 'dist'), { recursive: true });
const pkg = JSON.parse(readFileSync(path.join(repo, 'package.json'), 'utf8'));
writeFileSync(path.join(dest, 'package.json'), JSON.stringify({ name: 'mar-protocol', version: pkg.version, type: 'module', main: 'dist/index.js', exports: { '.': './dist/index.js' } }, null, 2));
console.log(`SDK ${pkg.version} copié dans nodejs-project/mar-protocol`);
