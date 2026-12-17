# MAR pour Android

Application Capacitor (TypeScript sans framework d'interface) qui embarque le SDK MAR et un proxy local compatible OpenAI. Aucun serveur central, aucune télémétrie, aucun compte : la mémoire reste dans le dossier privé de l'application.

## État réel

| Élément | État |
|---|---|
| Logique (réglages, curseur, RAG, badge, valise, contrôleur) | testée (`tests/android-app.test.ts`) |
| Moteur embarqué (`nodejs-project/handler.mjs`) exécuté avec le vrai SDK | testé via un canal en mémoire, sous Node ≥ 22 |
| Compilation de l'APK | **non réalisée ici** (pas d'Android SDK ni de réseau dans l'environnement de développement) |
| Exécution sur un appareil | **non testée** |
| API du plugin `capacitor-nodejs` | écrite d'après sa documentation, **non vérifiée** contre le plugin réel |

Si une étape échoue sur votre machine, c'est probablement dans les deux dernières lignes : signalez le message d'erreur exact.

## Limites connues

- **Node 18 sur Android.** nodejs-mobile fournit Node 18. `node:sqlite` exige Node ≥ 22.5 : le mode RAG « Léger (SQLite FTS5) » est donc **grisé avec sa raison** et refusé par le moteur. Le mode « Jeu-PNJ » (mémoire par entité) est disponible. Le mode « Sémantique » n'est pas câblé (aucun modèle d'embeddings fourni).
- **Interrupteur « KV Cache »** : l'option est transmise, mais elle n'a aucun effet tant que le moteur local n'expose pas son cache (voir `docs/KVCACHE.md`).
- Le proxy n'écoute que sur `127.0.0.1`. Un moteur d'inférence local (par exemple llama.cpp ou Ollama dans Termux) doit tourner séparément ; l'URL amont se règle dans l'application.
- Le service d'avant-plan vient du plugin `@capawesome-team/capacitor-android-foreground-service` ; sans lui, Android peut suspendre le proxy quand l'écran s'éteint.

## Prérequis

- Node ≥ 22 et npm sur la machine de build ; JDK 17 ; Android SDK (plateforme 34) avec `ANDROID_HOME` défini.
- Le dépôt compilé : `npm ci && npm run build` à la racine.

## Construire l'APK de débogage

```bash
cd app-android
npm install
npx tsc -p tsconfig.json --noEmit     # vérification des types
npx cap add android                    # génère android/ (non versionné)
```

Puis :

```bash
npm run build:android
```

Ce script : copie le SDK compilé dans `nodejs-project/mar-protocol` (`prepare:node`), compile l'interface et copie `www/` (`build:web`), applique `android-overlay/` (`apply:overlay`), lance `cap sync`, puis `./gradlew assembleDebug`. L'APK se trouve dans `android/app/build/outputs/apk/debug/app-debug.apk`.

`apply:overlay` fusionne `AndroidManifest.additions.xml` dans `android/app/src/main/AndroidManifest.xml` (permissions réseau, service d'avant-plan ; relancer le script ne duplique rien) et copie le moteur Node dans `android/app/src/main/assets/nodejs/`. Deux points restent manuels : le fichier `res/xml/network_security_config.xml` décrit dans l'overlay, et la vérification, dans la documentation de `capacitor-nodejs`, du dossier lu par le plugin (`nodeDir` vaut `nodejs` dans `capacitor.config.json`).

Le même enchaînement tourne dans `.github/workflows/android.yml` lorsqu'un tag `android-v*` est poussé (voir « Télécharger l'APK » dans le README principal).

Installation directe : `adb install -r android/app/build/outputs/apk/debug/app-debug.apk`.

## Utilisation

1. Activez le proxy, puis copiez `http://127.0.0.1:8080/v1` (bouton « Copier ») dans votre client compatible OpenAI. La pastille indique l'état réel du proxy ; si le démarrage échoue, l'interrupteur retombe sur « arrêté » avec la raison.
2. Choisissez la fenêtre : Éco 2k, Équilibré 4k, Profond 16k, Max 32k. « Auto-Intelligent » propose une taille selon la requête ; toucher le curseur le désactive. Il propose, il n'impose pas.
3. Choisissez le mode de rappel (RAG).
4. « Valise .mar » : l'import vérifie le fichier **avant** de toucher à la mémoire. Badge vert « Mémoire Vérifiée » ou rouge « Fichier Altéré ». Un export n'est remis que s'il se vérifie lui-même.

Les clés d'API saisies restent dans le stockage local de l'application ; elles ne sont jamais écrites dans le `.mar`.

## Architecture

```
src/logic/        logique pure (testée sans Android)
src/backend/      interface Backend, MockBackend, NodeMobileBackend (canal mar:req / mar:res, octets en base64)
src/ui/main.ts    accueil + 4 panneaux
nodejs-project/   moteur Node embarqué : handler.mjs (méthodes), main.mjs (canal)
scripts/          prepare-node.mjs, copy-web.mjs
android-overlay/  ajouts à appliquer au projet généré
```

## Tests

Depuis la racine du dépôt : `npm test` (inclut `tests/android-app.test.ts`).
