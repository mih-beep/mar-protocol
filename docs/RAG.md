# RAG sémantique

Ce document décrit la recherche sémantique de MAR : son fonctionnement, sa configuration, son format sur disque, ses limites, et ce qui reste à faire. Les règles sont vérifiées par `tests/embeddings.test.ts`, `tests/semantic-rag.test.ts` et `tests/semantic-ui.test.ts`.

## En bref

- Trois modes de rappel : **Classique** (mots, SQLite FTS5, aucune configuration), **Sémantique** (sens) et **Mots + sens** (les deux, fusionnés).
- Le moteur **Sémantique** par défaut est un modèle local embarqué, `multilingual-e5-small` (environ 118 Mo, ONNX, hors ligne). **Ollama** reste possible, en option avancée.
- Par défaut, MAR reste en Classique. Tant qu'aucun moteur sémantique n'est activé, rien ne change.
- Le modèle local calcule sur ce poste ou sur ce téléphone. Avec Ollama, le calcul se fait sur le serveur que vous configurez.
- Chaque passage retrouvé est relu dans le message scellé et vérifié avant d'être présenté. Un passage modifié est refusé et compté.
- L'index est un cache : il se reconstruit à partir de la mémoire scellée. La mémoire n'est jamais modifiée.

## Modes

| Mode | Moteur | Classement |
|---|---|---|
| Classique | SQLite FTS5 | Score BM25 (rang seul, voir « Limites ») |
| Sémantique | Modèle local ONNX (défaut) ou embeddings Ollama | Similarité cosinus, un passage par message |
| Mots + sens | Les deux | Fusion RRF, constante k = 60, sur les rangs des deux |

Dans l'interface, « Sémantique » correspond au moteur d'embeddings. Le mode expert permet de choisir « Mots et sens » (recommandé) ou « Sens seul ».

Si le moteur sémantique activé répond au démarrage et qu'aucun choix de rappel n'a été enregistré, MAR utilise Mots + sens, sans l'enregistrer. Un moteur jamais activé n'est pas chargé au démarrage.

## Configuration

1. Dans la carte RAG, cliquez sur « Configurer la recherche sémantique ». **Local (recommandé)** est coché : cliquez sur **Tester**, puis sur **Enregistrer**. Le modèle doit être présent (voir « Moteur local embarqué »).
2. Pour Ollama (option avancée), choisissez « Ollama (avancé) » : indiquez son adresse (par défaut `http://127.0.0.1:11434`) et un modèle : `nomic-embed-text`, `mxbai-embed-large`, `all-minilm`, ou un autre de votre choix. Puis **Tester**, puis **Enregistrer**.
3. Cliquez sur **Indexer maintenant** pour calculer l'index en arrière-plan, avec sa progression. Sans cette étape, l'index se complète pendant les recherches.

Sur la machine qui fait tourner Ollama, installez le modèle une fois : `ollama pull nomic-embed-text`.

Les préfixes de `nomic-embed-text` et de `mxbai-embed-large` suivent leurs fiches modèle. À vérifier avec votre version d'Ollama.

Le moteur local (sans Ollama) est décrit plus bas, dans « Moteur local embarqué (ONNX) ».

## Interface de programmation (serveur)

| Route | Rôle |
|---|---|
| `GET /api/rag/embeddings/status` | État : configuration, disponibilité, empreinte, progression, dernière recherche |
| `POST /api/rag/embeddings/config` | Valide (`dryRun: true`) puis enregistre `{ backend: 'ollama', url, model }` |
| `POST /api/rag/embeddings/index` | Lance l'indexation en arrière-plan (202) |
| `POST /api/rag/embeddings/clear` | Efface l'index sémantique |
| `POST /api/rag/embeddings/mode` | Choisit `fts5`, `semantic` ou `hybrid` |

Les erreurs portent un code `embed-*` (par exemple `embed-unreachable`, `embed-model-missing`, `embed-timeout`, `embed-model-changed`). Chaque code a une traduction française et anglaise dans `app/public/i18n.js`, sous `api.embed-*`.

## Découpage

- Passages de 1 800 caractères, recouvrement de 220.
- Coupure préférée : fin de paragraphe, puis fin de phrase, puis espace. Sinon, coupure franche.
- Jamais au milieu d'une paire de substitution (emoji).
- Les positions sont comptées en caractères UTF-16, pas en tokens.

## Classement

- **Sens seul** : similarité cosinus. Un seul passage par message (le meilleur), 40 messages au plus.
- **Mots + sens** : fusion RRF. Le score d'un message vaut la somme de 1 / (60 + rang) sur le classement sémantique et sur le classement par mots.
- Le budget de tokens (`maxTokens`) s'applique après le classement.

## Index sur disque

- Un fichier JSONL par onglet : `<données>/rag/embeddings/<empreinte de l'onglet>/index.jsonl`. Le nom du dossier est un SHA-256 tronqué de l'onglet : un nom de session brut n'est jamais utilisé comme chemin.
- Chaque ligne contient : l'identifiant du passage (empreinte du checkpoint, index du message, décalage, longueur), les empreintes SHA-256 du message et du passage, le vecteur, l'empreinte du moteur et la date d'indexation.
- Les ajouts se font en fin de fichier. Une ligne abîmée est ignorée et comptée (`corruptLines`).
- La progression est mémorisée par onglet (`progress.json`) : seuls les nouveaux messages sont calculés.
- Les vecteurs sont chargés en mémoire, par onglet. La recherche est exacte (force brute, cosinus) : pas d'index approximatif dans cette version.

## Empreinte du moteur

L'empreinte est `{ modèle, dimensions, SHA-256 }` :

- Ollama : `ollama:<modèle>:<dimensions>`. Pas de SHA-256 : un nom de modèle n'est pas un hachage.
- ONNX : `onnx:<modèle>:<dimensions>:<16 premiers caractères du SHA-256 des poids>`.

Deux index d'empreintes différentes ne sont jamais mélangés :

- Changement de modèle : l'index est marqué invalide (`model-changed`).
- En « Sens seul », la recherche échoue avec un message explicite.
- En « Mots + sens », la recherche se replie sur les mots, et le repli est affiché.

Limite : un modèle Ollama réinstallé sous le même nom ne change pas l'empreinte.

## Vérification MAR

Chaque passage retrouvé est relu depuis le message scellé avant d'être présenté :

- l'empreinte du message doit correspondre ;
- l'empreinte du passage et son extrait exact doivent correspondre ;
- un passage refusé est compté dans le rapport RAG, jamais présenté.

Un extrait sans référence est toujours refusé, car il ne peut pas être vérifié. La vérification d'un extrait s'ajoute à la vérification existante (champ `span`) : un message entier se vérifie comme avant. Ce point est couvert par les tests.

## Repli et erreurs

- Sans moteur sémantique activé : mode Classique, sans erreur.
- Ollama injoignable en « Mots + sens » : résultats par mots, avec « Sémantique indisponible : {raison} » dans l'interface et `lastError` côté SDK.
- Ollama injoignable en « Sens seul » : erreur explicite. Aucun résultat n'est inventé.

## Moteur local embarqué (ONNX)

**Ce qui est fourni.** Le modèle `multilingual-e5-small` (dépôt `Xenova/multilingual-e5-small`, poids quantifiés `q8`, 384 dimensions, environ 118 Mo). Quatre fichiers : `config.json`, `tokenizer.json`, `tokenizer_config.json` et `onnx/model_quantized.onnx`. Le moteur ne va jamais sur le réseau : `allowRemoteModels = false`, `useBrowserCache = false`. Il lit le modèle dans son dossier.

**Où se trouve le modèle.**

- Bureau et web : la variable `MAR_ONNX_MODEL_DIR`, sinon `<dossier de données>/models/multilingual-e5-small`. Ce dossier contient `manifest.json` et les quatre fichiers.
- APK : `app-android/scripts/prepare-node.mjs` le copie dans `www/nodejs/models/multilingual-e5-small/`, depuis `MAR_ONNX_MODEL_SRC` ou depuis le cache Hugging Face de la machine de compilation. Avec `MAR_REQUIRE_MODEL=1`, la compilation échoue si le modèle manque. Sans cette variable, elle s'arrête avec un avertissement, et l'APK reste en recherche par mots.

**Intégrité.** `manifest.json` liste chaque fichier avec son SHA-256. `prepare-node` calcule ces empreintes. Un SHA à `null` produit un avertissement (la vérification est ignorée). Une empreinte épinglée qui ne correspond pas refuse le modèle (`model-changed`). Un fichier listé et absent est refusé (`model-files-missing`).

**Moteur.** `@huggingface/transformers` est chargé à la demande. Le périphérique vaut `cpu` par défaut (le build Node de transformers refuse `wasm`) ; `MAR_EMBED_DEVICE` le change. Si le paquet manque, l'erreur est claire (`engine-unavailable`) : il n'y a jamais de repli silencieux.

**Sur le bureau.** Le paquet de bureau ne fournit ni le modèle ni `@huggingface/transformers`. Pour l'utiliser, installez le paquet (`npm install @huggingface/transformers` ; le dépôt le liste en devDependency, mais le paquet de bureau ne l'embarque pas) et copiez le dossier du modèle. Sinon, choisissez Ollama. Le dialogue l'indique.

**Sur l'APK.**

- Le mode « Sémantique » reste grisé, avec sa raison, tant que le modèle n'est pas dans le paquet.
- Avec le modèle, l'interface affiche « Modèle : multilingual-e5-small · ~118 Mo · 0 réseau · 384 dim », un bouton **Indexer** avec sa progression, et une ligne de statistiques. L'indexation est facultative : la recherche indexe aussi les messages qui manquent.
- Taille : l'APK avec le modèle est beaucoup plus lourde que la version 0.7. Estimation : environ 280 Mo (modèle d'environ 118 Mo, plus le moteur ONNX copié), à confirmer dans le journal CI. Google Play limite le module de base à 200 Mo compressés (aide Google Play, « Limites de taille maximales ») ; les poids quantifiés se compressent peu, donc cette APK dépasse cette limite. La distribution reste GitHub Releases.
- CI : `.github/workflows/android.yml` télécharge le modèle pendant le build, l'embarque, puis contrôle le moteur copié et l'APK produite. Détail : section « CI : téléchargement et embarquement du modèle ». Cette étape n'a pas encore été exécutée sur GitHub Actions.

**Risques connus, non vérifiés.**

- `@huggingface/transformers` peut importer `onnxruntime-node`, un binaire natif sans version Android. Le paquet est copié dans la fermeture de dépendances. S'il bloque le chargement, l'APK le signale (`engine-unavailable`). À vérifier sur un appareil. `verify-engine.mjs` signale dans le journal CI les imports statiques de ce binaire ; ce contrôle ne prouve pas le fonctionnement sur Android.
- Le WebAssembly dans la WebView ou dans Node mobile n'a pas été exécuté.
- Mémoire : estimation de 200 à 300 Mo pendant le calcul sur un téléphone.
- La fermeture de dépendances est copiée à plat : deux versions d'un même paquet ne sont pas gérées.

## CI : téléchargement et embarquement du modèle

Le workflow `.github/workflows/android.yml` (tags `android-v*`) enchaîne ces étapes :

1. **Dépendances** : `npm ci` à la racine. `@huggingface/transformers` doit figurer dans `package.json` et dans `package-lock.json` (commit du mainteneur, pas encore présent dans ce dépôt). Sans lui, `prepare-node` échoue avec `MAR_REQUIRE_MODEL=1`.
2. **Téléchargement** : `app-android/scripts/fetch-model.mjs` récupère les quatre fichiers de `Xenova/multilingual-e5-small` dans `app-android/.mar-models/multilingual-e5-small/`. Il résout la révision `main` (ou `MAR_MODEL_REVISION`) en commit exact, l'affiche dans le journal, et vérifie chaque fichier contre son empreinte LFS quand l'API la fournit. Un cache `actions/cache` évite de retélécharger un fichier déjà bon.
3. **Préparation** : `prepare:node` reçoit `MAR_ONNX_MODEL_SRC` et `MAR_REQUIRE_MODEL=1`. Il copie le modèle dans `www/nodejs/models/multilingual-e5-small/`, écrit le manifeste avec les SHA-256, et échoue si le modèle ou transformers manque.
4. **Contrôle du moteur** : `app-android/scripts/verify-engine.mjs www/nodejs` vérifie le manifeste, les SHA-256, la résolution de `@huggingface/transformers` depuis `www/nodejs/`, et signale les imports statiques de `onnxruntime-node`. Puis `tests/embeddings-onnx-real.test.ts` s'exécute sur le modèle copié. Le job exige `# pass 1` : un test ignoré fait échouer le job.
5. **Contrôle de l'APK** : après Gradle, le job vérifie que l'APK contient le manifeste, les poids et `@huggingface/transformers`. Il échoue sinon.

**Build local avec le modèle** (après `npm ci` à la racine) :

```
node app-android/scripts/fetch-model.mjs
cd app-android
MAR_ONNX_MODEL_SRC="$PWD/.mar-models/multilingual-e5-small" MAR_REQUIRE_MODEL=1 npm run build:android
```

**Ce que la CI prouve** : le téléchargement, la présence des fichiers et de leurs empreintes, la résolution de transformers, le chargement du modèle sur l'hôte Linux (test réel), la présence de tout cela dans l'APK.

**Ce que la CI ne prouve pas** : le chargement du moteur dans la WebView Android (WASM, `onnxruntime-node`), la mémoire, le temps d'indexation sur téléphone.

**À confirmer après le premier build :**

- le commit résolu (affiché dans le journal) : à figer avec `MAR_MODEL_REVISION` ;
- les SHA-256 des quatre fichiers : à inscrire dans `app-android/model-manifest.json` ;
- la taille réelle du modèle : un miroir tiers affiche `model_quantized.onnx` à 470 Mo, ce qui ne correspond pas aux 118 Mo annoncés. Le fichier officiel fait foi ;
- les doublons de `onnxruntime-web` affichés par `npm ls` ;
- la version minimale de transformers : `dtype` est une option de la v3 ; la version retenue est celle du lockfile.

## Ce qui est testé, et ce qui ne l'est pas

Testé automatiquement :

- l'adaptateur Ollama, contre un serveur HTTP local, pour chaque panne ;
- l'adaptateur ONNX, contre un modèle factice (SHA-256, lots, erreurs, moteur absent, avertissement sans SHA épinglé) ;
- le découpage, l'index JSONL, la recherche sémantique et hybride, le repli, le changement de modèle, un passage falsifié ;
- le moteur sémantique de l'APK, avec le vrai SDK et un chargeur factice : démarrage du proxy, indexation avec progression, seconde indexation sans recalcul, refus propre sans modèle ;
- le bureau sans modèle et avec un modèle incomplet : refus propre, rien d'enregistré ; un réglage Ollama ancien reste Ollama ;
- la préparation de `www/nodejs` : fermeture des dépendances, copie du modèle tout ou rien, empreintes inscrites ;
- le téléchargement du modèle (`fetch-model.mjs`) contre un faux Hugging Face local : commit résolu, empreinte fausse, fichier absent, API en panne, fichiers déjà présents réutilisés ;
- le contrôle du moteur copié (`verify-engine.mjs`) : manifeste, SHA-256, résolution de transformers, imports statiques de `onnxruntime-node` ;
- l'interface : textes français et anglais, absence de jargon en mode débutant, dialogue présent.

Non testé, à vérifier à la main :

- un vrai Ollama installé avec `nomic-embed-text`, et la qualité réelle des résultats ;
- le moteur ONNX réel (`@huggingface/transformers` et le modèle), qui ne s'installe pas dans l'environnement de test. Le test `tests/embeddings-onnx-real.test.ts` s'exécute quand les deux sont présents, et s'ignore sinon : `MAR_ONNX_MODEL_DIR=<dossier> node --import tsx --test tests/embeddings-onnx-real.test.ts` ;
- le workflow `android.yml` sur GitHub Actions, et le téléchargement réel depuis Hugging Face (l'environnement de travail n'a pas accès au réseau) ;
- le WebAssembly dans la WebView d'Android, sur un appareil réel ; la taille réelle de l'APK ; le temps d'indexation sur téléphone ; la mémoire utilisée.

## Versions

Le SDK reste en 4.0.0. Son point d'entrée exporte désormais le moteur sémantique (ajout additif). Le module `src/rag-local.ts` (FTS5) n'a pas été modifié.
