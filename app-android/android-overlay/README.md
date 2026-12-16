Fichiers à appliquer sur le projet Android généré par `npx cap add android` (le dossier `android/` n'est pas versionné : il est régénérable).

1. `AndroidManifest.additions.xml` : permissions à ajouter dans `android/app/src/main/AndroidManifest.xml`.
2. Copier `nodejs-project/` dans `android/app/src/main/assets/nodejs/` (le plugin le lit ; vérifiez le nom du dossier dans la documentation de `capacitor-nodejs`).
