# MAR pour Android

Application Capacitor 9 (TypeScript sans framework d'interface) qui embarque le SDK MAR et un proxy local compatible OpenAI. Aucun serveur central, aucune télémétrie, aucun compte : la mémoire reste dans le dossier privé de l'application.

## État réel

| Élément | État |
|---|---|
| Logique (réglages, curseur, RAG, badge, valise, contrôleur) | testée (`tests/android-app.test.ts`) |
| Moteur embarqué (`nodejs-project/handler.mjs`) exécuté avec le vrai SDK | testé via un canal en mémoire, sous Node 22 |
| Pont JavaScript du plugin `@capawesome/capacitor-nodejs` (0.4, Capacitor 9, Node.js 24.5) | écrit d'après sa documentation, **non vérifié** sur appareil : la correspondance des arguments de `channel.on` côté Node n'est pas documentée |
| Workflow `android.yml` avec Capacitor 9 | **non exécuté** avec cette version : à confirmer au premier run vert sur GitHub Actions |
| Exécution sur un appareil | **non testée** |

Si une étape échoue sur votre machine ou dans le workflow, signalez le message d'erreur exact.

## Limites connues

- **Node 24.5 sur Android.** `node:sqlite` est natif : le mode RAG « Léger (SQLite FTS5) » est proposé quand le moteur le détecte. Le mode « Jeu-PNJ » (mémoire par entité) est disponible. Le mode « Sémantique » n'est pas câblé (aucun modèle d'embeddings fourni).
- **Pas de repli sur le moteur factice dans l'APK.** Si le moteur Node ne démarre pas, l'écran affiche la raison. Le moteur factice (`MockBackend`) ne sert que dans un navigateur (aperçu).
- **Interrupteur « KV Cache »** : l'option est transmise, mais elle n'a aucun effet tant que le moteur local n'expose pas son cache (voir `docs/KVCACHE.md`).
- Le proxy n'écoute que sur `127.0.0.1`. Un moteur d'inférence local (par exemple llama.cpp ou Ollama dans Termux) doit tourner séparément ; l'URL amont se règle dans l'application.
- Le moteur Node ne peut être démarré qu'une fois par lancement de l'app : pas d'arrêt ni de redémarrage du runtime depuis le plugin.
- Le service d'avant-plan vient du plugin `@capawesome-team/capacitor-android-foreground-service` (9.x) ; sans lui, Android peut suspendre le proxy quand l'écran s'éteint.
- **Taille de l'APK** : le plugin Node télécharge ses binaires à la compilation (GitHub) ; chaque architecture CPU ajoute plusieurs dizaines de Mo.
- **Android 8.0 minimum** (minSdk 26) : Android 7 et antérieurs ne sont plus pris en charge.

## Prérequis

- Node ≥ 24 et npm sur la machine de build (Capacitor 9 l'exige) ; JDK 21 ; Android SDK avec les plateformes 34, 35 et 37 et `ANDROID_HOME` défini.
- Le dépôt installé : `npm ci` à la racine (les dépendances `diff` et le SDK compilé sont copiés depuis là).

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

Ce script : copie le moteur Node et le SDK dans `www/nodejs/` (`prepare:node`), compile l'interface dans `www/` (`build:web`), fusionne `android-overlay/` dans le manifeste (`apply:overlay`), lance `cap sync`, puis `./gradlew assembleDebug`. L'APK se trouve dans `android/app/build/outputs/apk/debug/app-debug.apk`.

`prepare:node` écrit le moteur dans `www/nodejs/` : le plugin le lit à cet endroit, puisque `nodeDir` (`nodejs`) est relatif à `webDir` (`www`). `apply:overlay` ne fait que le manifeste (permissions réseau, service d'avant-plan ; relancer le script ne duplique rien). Un point reste manuel : le fichier `res/xml/network_security_config.xml` décrit dans l'overlay.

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
src/backend/      interface Backend, MockBackend, NodeMobileBackend (canal mar:req / mar:res, octets en base64), nodejsChannel (pont du plugin)
src/ui/main.ts    accueil + 4 panneaux ; démarrage du moteur et attente de « ready »
nodejs-project/   moteur Node embarqué : handler.mjs (méthodes), main.mjs (canal bridge)
scripts/          prepare-node.mjs (www/nodejs), copy-web.mjs, apply-overlay.mjs (manifeste)
android-overlay/  permissions et service à fusionner dans le manifeste généré
```

## Tests

Depuis la racine du dépôt : `npm test` (inclut `tests/android-app.test.ts`).
