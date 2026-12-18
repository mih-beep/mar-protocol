# RAG sémantique

Ce document décrit la recherche sémantique de MAR : son fonctionnement, sa configuration, son format sur disque, ses limites, et ce qui reste à faire. Les règles sont vérifiées par `tests/embeddings.test.ts`, `tests/semantic-rag.test.ts` et `tests/semantic-ui.test.ts`.

## En bref

- Trois modes de rappel : **Classique** (mots, SQLite FTS5, aucune configuration), **Sémantique** (sens, par Ollama) et **Mots + sens** (les deux, fusionnés).
- Par défaut, MAR reste en Classique. Sans Ollama configuré, rien ne change.
- Les embeddings sont calculés par le serveur Ollama que vous configurez, sur votre machine ou sur votre réseau.
- Chaque passage retrouvé est relu dans le message scellé et vérifié avant d'être présenté. Un passage modifié est refusé et compté.
- L'index est un cache : il se reconstruit à partir de la mémoire scellée. La mémoire n'est jamais modifiée.

## Modes

| Mode | Moteur | Classement |
|---|---|---|
| Classique | SQLite FTS5 | Score BM25 (rang seul, voir « Limites ») |
| Sémantique | Embeddings Ollama | Similarité cosinus, un passage par message |
| Mots + sens | Les deux | Fusion RRF, constante k = 60, sur les rangs des deux |

Dans l'interface, « Sémantique » correspond au moteur d'embeddings. Le mode expert permet de choisir « Mots et sens » (recommandé) ou « Sens seul ».

Si Ollama répond au démarrage et qu'aucun choix de rappel n'a été enregistré, MAR utilise Mots + sens, sans l'enregistrer.

## Configuration

1. Dans la carte RAG, cliquez sur « Configurer la recherche sémantique ».
2. Indiquez l'adresse d'Ollama (par défaut `http://127.0.0.1:11434`) et choisissez un modèle : `nomic-embed-text`, `mxbai-embed-large`, `all-minilm`, ou un autre modèle de votre choix.
3. Cliquez sur **Tester**, puis sur **Enregistrer**.
4. Cliquez sur **Indexer maintenant** pour calculer l'index en arrière-plan, avec sa progression. Sans cette étape, l'index se complète pendant les recherches.

Sur la machine qui fait tourner Ollama, installez le modèle une fois : `ollama pull nomic-embed-text`.

Les préfixes de `nomic-embed-text` et de `mxbai-embed-large` suivent leurs fiches modèle. À vérifier avec votre version d'Ollama.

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

- Sans Ollama configuré : mode Classique, sans erreur.
- Ollama injoignable en « Mots + sens » : résultats par mots, avec « Sémantique indisponible : {raison} » dans l'interface et `lastError` côté SDK.
- Ollama injoignable en « Sens seul » : erreur explicite. Aucun résultat n'est inventé.

## Android

L'APK v0.7 ne branche pas la recherche sémantique. Le mode s'affiche désactivé, avec la raison « configurer Ollama : pas encore disponible dans l'app Android (version actuelle) ». Le RAG Léger (FTS5) reste actif.

## Phase 2 : moteur local ONNX (code présent, non branché)

Le code est dans `src/embeddings-onnx.ts`. Il est testé avec un moteur factice. Il n'est pas proposé dans l'interface, où l'option ONNX est grisée avec la mention « Phase 2 — voir docs/RAG.md ». Pour le brancher :

1. Sur une machine connectée, ajouter `@huggingface/transformers` et régénérer le lockfile. Ce n'est pas fait aujourd'hui : sans lockfile à jour, `npm ci` échouerait.
2. Télécharger un modèle d'embeddings multilingue (par exemple `multilingual-e5-small`, environ 118 Mo) dans un dossier contenant un `manifest.json`.
3. Renseigner dans le manifeste le SHA-256 de chaque fichier. Sans empreinte, le modèle est refusé.
4. Trancher la taille de l'APK : inclure les poids (environ 118 Mo) dans le paquet, ou les télécharger après l'installation.
5. Vérifier le moteur sur Android. `onnxruntime-node` n'a pas de binaire Android. Une exécution en WebAssembly, pilotée par `MAR_EMBED_DEVICE`, est une hypothèse à tester.
6. Activer l'option dans l'interface.

## Ce qui est testé, et ce qui ne l'est pas

Testé automatiquement :

- l'adaptateur Ollama, contre un serveur HTTP local, pour chaque panne ;
- l'adaptateur ONNX, contre un modèle factice (SHA-256, lots, erreurs, moteur absent) ;
- le découpage, l'index JSONL, la recherche sémantique et hybride, le repli, le changement de modèle, un passage falsifié ;
- l'interface : textes français et anglais, absence de jargon en mode débutant, dialogue présent.

Non testé, à vérifier à la main :

- un vrai Ollama installé avec `nomic-embed-text`, et la qualité réelle des résultats ;
- le moteur ONNX réel, qui ne s'installe pas dans l'environnement de test ;
- l'APK sur appareil. La recherche sémantique n'y est pas branchée.

## Versions

Le SDK reste en 4.0.0 et l'APK en 3.0.0. Le module `src/rag-local.ts` (FTS5) n'a pas été modifié.
