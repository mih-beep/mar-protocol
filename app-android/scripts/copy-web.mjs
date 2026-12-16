// Les fichiers statiques sont déjà dans www/ ; tsc écrit le JavaScript dans www/js. Rien d'autre à faire : ce script vérifie que la construction est complète.
import { existsSync } from 'node:fs';
for (const f of ['www/index.html', 'www/style.css', 'www/js/ui/main.js']) if (!existsSync(new URL('../' + f, import.meta.url))) { console.error(`manquant : ${f} (lancez d'abord tsc)`); process.exit(1); }
console.log('web prêt (www/)');
