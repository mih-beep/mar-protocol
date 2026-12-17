// Applique android-overlay/ au projet Android généré par `npx cap add android` :
//  - ajoute les permissions et le service d'avant-plan à AndroidManifest.xml.
// Le moteur Node n'est PAS copié ici : prepare-node.mjs l'écrit dans www/nodejs/, et cap sync le transporte avec le web (webDir = www).
// Idempotent : relancer le script ne duplique rien.
// Prérequis : android/ existe (npx cap add android).
// Non couvert : le fichier res/xml/network_security_config.xml décrit dans android-overlay/ (à faire à la main si besoin).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifestPath = path.join(app, 'android', 'app', 'src', 'main', 'AndroidManifest.xml');
const additionsPath = path.join(app, 'android-overlay', 'AndroidManifest.additions.xml');

// Valeur de l'attribut android:name, utilisée pour reconnaître une entrée déjà présente.
function nameOf(line) {
  const m = /android:name="([^"]+)"/.exec(line);
  if (!m) throw new Error(`Entrée sans android:name : ${line}`);
  return m[1];
}

// Fusionne les lignes <uses-permission> et <service> de `additions` dans `manifest`.
// Les permissions vont avant <application> (enfants directs de <manifest>), le service dans <application>.
// Retourne le manifeste fusionné et la liste des entrées ajoutées (vide si déjà à jour).
export function mergeManifest(manifest, additions) {
  const entries = additions
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('<uses-permission') || l.startsWith('<service'));
  const permissions = entries.filter((l) => l.startsWith('<uses-permission'));
  const services = entries.filter((l) => l.startsWith('<service'));

  const appStart = manifest.indexOf('<application');
  const appEnd = manifest.lastIndexOf('</application>');
  if (appStart < 0 || appEnd < 0 || appEnd < appStart) {
    throw new Error('AndroidManifest.xml : balise <application> introuvable ou mal formée.');
  }

  const added = [];
  const toPermissions = permissions.filter((l) => !manifest.includes(`android:name="${nameOf(l)}"`));
  const toServices = services.filter((l) => !manifest.includes(`android:name="${nameOf(l)}"`));

  // Début de la ligne qui contient `index` : on insère des lignes entières, pas au milieu d'une indentation.
  const lineStart = (text, index) => text.lastIndexOf('\n', index - 1) + 1;

  let out = manifest;
  // Insertion de la fin vers le début pour que les index calculés restent valables.
  if (toServices.length) {
    const at = lineStart(out, out.lastIndexOf('</application>'));
    out = out.slice(0, at) + toServices.map((l) => `        ${l}\n`).join('') + out.slice(at);
    added.push(...toServices.map(nameOf));
  }
  if (toPermissions.length) {
    const at = lineStart(out, out.indexOf('<application'));
    out = out.slice(0, at) + toPermissions.map((l) => `    ${l}\n`).join('') + out.slice(at);
    added.push(...toPermissions.map(nameOf));
  }
  return { text: out, added };
}

function main() {
  if (!existsSync(manifestPath)) {
    throw new Error(`Projet Android absent (${path.relative(app, manifestPath)} introuvable) : lancez « npx cap add android ».`);
  }
  const before = readFileSync(manifestPath, 'utf8');
  const { text, added } = mergeManifest(before, readFileSync(additionsPath, 'utf8'));
  if (text !== before) writeFileSync(manifestPath, text);
  console.log(added.length ? `Ajouté au manifeste : ${added.join(', ')}` : 'Manifeste déjà à jour.');
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(`✗ ${err.message}`);
    process.exitCode = 1;
  }
}
