Fichiers à appliquer sur le projet Android généré par `npx cap add android` (le dossier `android/` n'est pas versionné : il est régénérable).

1. `AndroidManifest.additions.xml` : permissions et service d'avant-plan, fusionnés par `npm run apply:overlay` dans `android/app/src/main/AndroidManifest.xml`.

Le moteur Node n'est pas dans cet overlay : `npm run prepare:node` l'écrit dans `www/nodejs/`, et `cap sync` le copie avec le reste de l'interface (le plugin lit `nodejs` relatif à `webDir`).
