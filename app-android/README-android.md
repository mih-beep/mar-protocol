# MAR pour Android

Application Capacitor 9 (TypeScript sans framework d'interface) qui embarque le SDK MAR et un proxy local compatible OpenAI. Aucun serveur central, aucune télémétrie, aucun compte : la mémoire reste dans le dossier privé de l'application.

## État réel

| Élément | État |
|---|---|
| Logique (réglages, curseur, RAG, badge, valise, contrôleur) | testée (`tests/android-app.test.ts`) |
| Moteur embarqué (`nodejs-project/handler.mjs`) exécuté avec le vrai SDK | testé via un canal en mémoire, sous Node 22 |
| Pont JavaScript du plugin `@capawesome/capacitor-nodejs` (0.4, Capacitor 9, Node.js 24.5) | **vérifié sur appareil** le 18 déc. 2026 : le moteur Node.js 24 démarre, le plugin trouve `www/nodejs`, le canal JavaScript↔Node répond, le format d'arguments `payloadOf` fonctionne |
| Workflow `android.yml` avec Capacitor 9 | **exécuté** sur le tag `android-v0.7` : compilation verte en CI |
| Exécution sur un appareil Android (APK v0.7) | **testée** le 18 déc. 2026, périmètre limité : l'app s'ouvre, le proxy démarre, le RAG Léger (SQLite FTS5) est actif. **Non testés** : un premier échange avec un modèle, les statistiques (vides avant ce premier échange), l'export et l'import `.mar` réels |
| Recherche sémantique (modèle embarqué `multilingual-e5-small`, indexation, progression) | testée avec le vrai SDK et un chargeur factice (`tests/android-app.test.ts`) ; **moteur réel et modèle non testés sur appareil** |
| Journal du moteur, diagnostic (mode expert), carte d'erreur, préfixe `[MAR]` | testés (`app-android/test/journal.test.ts`) ; l'affichage sur appareil est **non vérifié** |

## Versions

| Version | Compilation (CI) | Test sur appareil |
|---|---|---|
| v0.7 | ✅ compilé ET testé | ✅ testé le 18 déc. 2026, périmètre limité (voir ci-dessous) |

L'APK v0.7 a été compilé en CI le 17 déc. 2026, puis testé sur un appareil Android réel le 18 déc. 2026, pour ce périmètre seulement : l'app s'ouvre, le proxy démarre, le RAG Léger est actif. Un premier échange avec un modèle (Ollama ou API) reste à faire ; les statistiques (écran « En chiffres ») apparaîtront à ce moment-là.

Si une étape échoue sur votre machine ou dans le workflow, signalez le message d'erreur exact.

## Limites connues

- **Node 24.5 sur Android.** `node:sqlite` est natif : le mode RAG « Léger (SQLite FTS5) » est proposé quand le moteur le détecte. Le mode « Jeu-PNJ » (mémoire par entité) est disponible. Le mode « Sémantique » utilise le modèle embarqué `multilingual-e5-small` (environ 118 Mo, hors ligne) quand le paquet le contient : bouton **Indexer**, progression et statistiques. Sans modèle dans le paquet, il reste grisé avec sa raison. La CI télécharge le modèle et l'embarque dans l'APK (section « Modèle sémantique embarqué » ci-dessous). Voir `docs/RAG.md`, « Moteur local embarqué (ONNX) ».
- **Pas de repli sur le moteur factice dans l'APK.** Si le moteur Node ne démarre pas, l'écran affiche la raison. Le moteur factice (`MockBackend`) ne sert que dans un navigateur (aperçu).
- **Interrupteur « KV Cache »** : l'option est transmise, mais elle n'a aucun effet tant que le moteur local n'expose pas son cache (voir `docs/KVCACHE.md`).
- Le proxy n'écoute que sur `127.0.0.1`. Un moteur d'inférence local (par exemple llama.cpp ou Ollama dans Termux) doit tourner séparément ; l'URL amont se règle dans l'application.
- Le moteur Node ne peut être démarré qu'une fois par lancement de l'app : pas d'arrêt ni de redémarrage du runtime depuis le plugin.
- Le service d'avant-plan vient du plugin `@capawesome-team/capacitor-android-foreground-service` (9.x) ; sans lui, Android peut suspendre le proxy quand l'écran s'éteint.
- **Taille de l'APK** : le plugin Node télécharge ses binaires à la compilation (GitHub) ; chaque architecture CPU ajoute plusieurs dizaines de Mo.
- **Android 8.0 minimum** (minSdk 26) : Android 7 et antérieurs ne sont plus pris en charge.

## Prérequis

- Node ≥ 24 et npm sur la machine de build (Capacitor 9 l'exige) ; JDK 21 ; Android SDK avec les plateformes 34, 35 et 36 (celles qu'installe le workflow) et `ANDROID_HOME` défini.
- Le dépôt installé : `npm ci` à la racine (les dépendances `diff` et le SDK compilé sont copiés depuis là).
- Le fichier `app-android/package-lock.json` n'est pas encore versionné : le workflow le signale et fait `npm install` (non reproductible). Pour le fixer : `npm install --package-lock-only` dans `app-android/` et à la racine, puis committer les deux lockfiles. Le workflow passera seul à `npm ci`.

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

## Modèle sémantique embarqué

- **Ce que fait la CI** : le workflow télécharge `Xenova/multilingual-e5-small` (quatre fichiers, environ 118 Mo) avec `app-android/scripts/fetch-model.mjs`, le place dans `app-android/.mar-models/multilingual-e5-small/`, puis le passe à `prepare:node` par `MAR_ONNX_MODEL_SRC`, avec `MAR_REQUIRE_MODEL=1`. Le build échoue si le modèle, le moteur ou transformers manque. Le contrôle final vérifie que l'APK contient le manifeste, les poids et transformers.
- **Taille** : environ 280 Mo pour l'APK de débogage android-v1.4, d'après le build CI. Le journal CI affiche la taille réelle (`ls -lh`).
- **Distribution** : GitHub Releases. Google Play limite le module de base à 200 Mo compressés : cette APK dépasse cette limite.
- **Sur téléphone** : la recherche sémantique n'est pas vérifiée. Le moteur passe par `onnxruntime-node`, un binaire natif dont le chargement sur Android n'a pas été prouvé. Dans l'APK, la recherche par mots (FTS5) reste le mode à utiliser.
- **Build local avec le modèle** (après `npm ci` à la racine et dans `app-android/`) :

  ```
  node app-android/scripts/fetch-model.mjs
  cd app-android
  MAR_ONNX_MODEL_SRC="$PWD/.mar-models/multilingual-e5-small" MAR_REQUIRE_MODEL=1 npm run build:android
  ```

  Sans `MAR_REQUIRE_MODEL=1`, le build continue sans modèle et l'APK reste en recherche par mots.
- **Prérequis** : `@huggingface/transformers` dans le `package.json` et le `package-lock.json` de la racine, à committer. Sans lui, la CI échoue.
- **Statut** : l'étape de modèle du workflow n'a pas encore été exécutée sur GitHub Actions. Le chargement sur appareil n'est pas vérifié.

## Utilisation

1. Activez le proxy, puis copiez `http://127.0.0.1:8080/v1` (bouton « Copier ») dans votre client compatible OpenAI. La pastille indique l'état réel du proxy ; si le démarrage échoue, l'interrupteur retombe sur « arrêté » avec la raison.
2. Choisissez la fenêtre : Éco 2k, Équilibré 4k, Profond 16k, Max 32k. « Auto-Intelligent » propose une taille selon la requête ; toucher le curseur le désactive. Il propose, il n'impose pas.
3. Choisissez le mode de rappel (RAG).
4. « Valise .mar » : l'import vérifie le fichier **avant** de toucher à la mémoire. Badge vert « Mémoire Vérifiée » ou rouge « Fichier Altéré ». Un export n'est remis que s'il se vérifie lui-même.

Les clés d'API saisies restent dans le stockage local de l'application ; elles ne sont jamais écrites dans le `.mar`.

## Comment tester en 5 minutes

Ce test couvre le chemin complet : téléphone → proxy → Ollama sur le PC → réponse → statistiques. Il suppose un PC avec Ollama et un téléphone Android 8.0 ou plus, sur le même réseau Wi-Fi.

1. **Installer l'APK** : `adb install -r app-debug.apk`, ou copiez le fichier sur le téléphone et ouvrez-le (il faut autoriser l'installation depuis cette source).
2. **Ouvrir MAR** : en mode débutant, l'écran présente quatre blocs : Proxy, Fenêtre, RAG, Valise .mar.
3. **Activer le proxy** : la pastille passe à « Actif » et l'adresse `http://127.0.0.1:8080/v1` apparaît. Le bouton « Copier » la met dans le presse-papiers.
4. **Brancher Ollama** : sur le PC, Ollama doit écouter sur le réseau local (`OLLAMA_HOST=0.0.0.0`, et le port 11434 ouvert dans le pare-feu). Dans MAR, indiquez l'URL amont `http://<IP-PC>:11434/v1` et le nom du modèle, tel qu'il apparaît dans `ollama list` (par exemple `llama3.2`).
5. **Envoyer un message** depuis Chatbox, ou tout client compatible OpenAI installé sur le même téléphone : URL de base `http://127.0.0.1:8080/v1`, clé quelconque, modèle choisi. Envoyez une phrase simple.
6. **Vérifier** : revenez dans MAR. L'écran « En chiffres » n'affiche des chiffres qu'après ce premier échange ; avant, il reste vide. C'est normal.

Le proxy doit rester actif quand l'écran s'éteint : le service d'avant-plan est censé le maintenir. Ce point reste à confirmer par le testeur. Si une étape échoue, copiez le journal (section suivante) et signalez le message exact.

## Collecter les logs en cas de problème

Si le moteur ne démarre pas, ou si une réponse ne vient pas :

1. Dans l'application, touchez **Journal** en haut de l'écran. Vous voyez les 20 derniers événements du moteur (démarrage, « ready », réponses, erreurs) et les 10 dernières erreurs de la page. Les lignes apparaissent en direct.
2. Touchez **Copier les logs** et collez le texte dans votre signalement : une ligne par événement, avec l'heure.
3. En mode expert (case « Mode expert » dans la configuration), **Diagnostic** indique l'état du démarrage, la version du plugin si elle est exposée, le dossier du moteur (`nodeDir`) et l'erreur brute de `start()`. **Copier le diagnostic** le met dans le presse-papiers.

Si l'app ne démarre pas du tout, la carte « Le moteur Node.js n'a pas démarré » propose **Voir les logs** et **Copier l'erreur** (message, diagnostic et fin du journal).

Les clés d'API et les contenus de messages n'apparaissent jamais dans le journal. Rien n'est envoyé automatiquement : les logs restent sur le téléphone.

Depuis un ordinateur, avec le débogage USB activé :

```bash
adb logcat | grep "\[MAR\]"
```

Les lignes de l'app commencent par `[MAR]` (par exemple `[MAR] start: appel de Nodejs.start()`). Le filtre porte sur ce texte, pas sur un tag : les messages de la page passent par le canal de console du WebView, dont le tag dépend de sa version. `adb logcat -s MAR:*` ne capte donc rien. Le journal natif du plugin Node n'est pas filtré par ce motif : gardez `adb logcat` complet si vous le cherchez.

## iOS — non supporté officiellement

Le plugin `@capawesome/capacitor-nodejs` supporte iOS (Swift Package Manager, JIT désactivé, simulateur arm64 seul). Un portage est donc techniquement possible, mais il n'est pas fourni ici :

- la distribution iOS passe par l'App Store : 99 $ par an, revue d'Apple, justification de l'exécution d'un runtime Node embarqué ;
- pas d'installation de test directe comme l'APK : les testeurs ont besoin d'un compte développeur ou de TestFlight ;
- aucun compte développeur Apple n'a été créé, et le dépôt ne contient pas de projet `ios/`.

Décision : Android et desktop suffisent pour l'instant. Les forks iOS sont bienvenus : le protocole est décrit dans [../docs/PROTOCOL.md](../docs/PROTOCOL.md), et la spécification suffit pour écrire un client compatible.

## Architecture

```
src/logic/        logique pure (testée sans Android) ; journal.ts : journal moteur, diagnostic, préfixe [MAR]
src/backend/      interface Backend, MockBackend, NodeMobileBackend (canal mar:req / mar:res, octets en base64),
                  nodejsChannel (pont du plugin), startNodejs (étapes journalisées, état du démarrage)
src/ui/main.ts    accueil + 4 panneaux ; démarrage du moteur, barre « Journal » / « Diagnostic », carte d'erreur
src/ui/diagnostics.ts  vues du journal, du diagnostic et de la carte d'erreur ; src/ui/dom.ts : aides DOM et copie
nodejs-project/   moteur Node embarqué : handler.mjs (méthodes), main.mjs (canal bridge, erreurs relayées)
scripts/          prepare-node.mjs (www/nodejs), copy-web.mjs, apply-overlay.mjs (manifeste)
android-overlay/  permissions et service à fusionner dans le manifeste généré
test/             journal.test.ts (format des logs, démarrage, canal ; lancé par le workflow)
```

## Tests

- Depuis la racine du dépôt : `npm test` (inclut `tests/android-app.test.ts`).
- Journal et démarrage : `node --import tsx --test app-android/test/journal.test.ts` (aussi lancé par `android.yml`).
