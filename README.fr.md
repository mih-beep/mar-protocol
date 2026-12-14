# MAR — Memory Absolute Recall

**Une couche d'exploitation de la mémoire pour l'IA locale : vérifiable, sur votre disque, dans un fichier qui vous appartient.**

*(English: [README.md](README.md), avec les benchmarks mesurés et les exemples.)*

## Qu'est-ce que MAR ?

Un modèle de langage ne se souvient de rien : il relit ce que l'application lui envoie à chaque tour, et rien ne prouve que ce texte est bien ce qui a été dit. MAR garde la mémoire *en dehors* du modèle, la scelle, et la vérifie avant que le modèle ne la voie.

Trois niveaux d'usage, une seule mémoire :

| Vous êtes... | Vous utilisez... | |
| :--- | :--- | :--- |
| non-développeur | l'application locale (`npm run app`) | conversation avec un modèle local, onglet **Mémoire** (export/import d'un fichier `.mar`), onglet **Proxy** |
| développeur | la commande `mar` et le SDK TypeScript | `mar chat`, `mar ingest`, `mar export`, `mar import`, `mar verify` |
| entreprise | le proxy compatible OpenAI | toute application qui parle l'API de chat OpenAI obtient une mémoire bornée et vérifiée, sans être modifiée |

```bash
npm install mar-protocol
npx mar --help
```

## Comment ça marche ?

Trois rôles distincts. Les confondre est le malentendu le plus fréquent.

* **Le RAG est le bibliothécaire (une commodité).** Il choisit *quels* passages semblent pertinents. MAR en fournit un sans configuration (SQLite FTS5, classement BM25, lexical : il trouve des mots, pas des synonymes) et accepte n'importe quel autre via `MAR_RAG_Interface`. Les hashs de MAR ne guident pas la recherche.
* **MAR est le notaire (cryptographique).** Chaque message est scellé dans un checkpoint chaîné par SHA-256 et arbre de Merkle. Quoi que renvoie le bibliothécaire, MAR relit l'original scellé, le compare à sa preuve et refuse un passage qui ne correspond pas, qui vient d'une autre session ou qui n'a pas de référence. L'unité de vérification est le **message entier**, jamais un fragment.
* **Le curseur est le budget.** `windowSize` (4 000 tokens par défaut, de 256 à 10 000 000) est la quantité de texte envoyée au modèle à chaque tour. C'est un réglage de coût, de latence et de mémoire ; l'application avertit quand il risque de saturer votre RAM.

## Pourquoi borner la fenêtre ?

Une fenêtre bornée est un budget, pas un handicap. Envoyer moins de texte coûte moins de prefill, demande un KV cache plus petit et répond plus vite : c'est de l'arithmétique (benchmarks du README anglais, mesurés sur un Celeron N4020).

Il y a aussi un argument de qualité, à manier avec prudence. Les études sur les longs contextes (par exemple Liu et al., 2023, *Lost in the Middle*) montrent qu'un modèle exploite parfois moins bien ce qui se trouve au milieu d'un prompt très long que ce qui est à ses extrémités, et qu'un long prompt contient aussi plus de texte hors sujet qui rivalise pour l'attention. L'effet dépend du modèle et de la tâche, et les modèles récents en souffrent moins. L'affirmation de MAR reste donc modeste : **si la sélection est bonne, un prompt court fait des bons messages est souvent aussi utile qu'un prompt énorme fait de tout, pour beaucoup moins de calcul.** Un tour complet (question + prefill + décodage) tient très souvent dans 4 000 à 32 000 tokens. Les tâches qui ont vraiment besoin de tout d'un coup (résumer un livre de 300 pages en une passe) demandent une fenêtre plus grande : déplacez le curseur et mesurez sur votre cas.

MAR ne rend pas un modèle plus intelligent. Il rend ce que le modèle lit plus petit, vérifiable et moins cher.

## Flux utilisateur

1. **Ingestion** : `mar ingest contrat.pdf` (txt, md, PDF texte simple) découpe le fichier en passages, scelle chacun (hash par passage, racine de Merkle par checkpoint) dans une bibliothèque.
2. **Sélection (RAG)** : à chaque question, le bibliothécaire propose des passages ; les derniers messages sont gardés.
3. **Vérification (MAR)** : chaque passage est relu depuis le store scellé et vérifié, dans les seules bibliothèques autorisées pour la session.
4. **Calcul (modèle)** : seul le contexte vérifié et borné est envoyé. La réponse est scellée.

## Cas d'usage

* **Individuel** : des mois de conversation avec un modèle local, une bibliothèque de documents personnelle, un fichier `.mar` à sauvegarder ou à emporter sur un autre ordinateur.
* **Entreprise** : un point d'entrée compatible OpenAI devant n'importe quel modèle cloud ; plusieurs agents (un médecin, un avocat) avec mémoires, fenêtres et bibliothèques séparées sur le même store disque ; une trace vérifiable de ce que chaque agent a vu.
* **État / souveraineté** : une mémoire qui reste sur des disques locaux, vérifiable hors ligne, portable sans format propriétaire (voir le fichier `.mar`).

## Le fichier `.mar` — votre intelligence portable

Un fichier unique qui contient votre mémoire. Vous pouvez le copier, l'envoyer, l'importer sur n'importe quel appareil compatible MAR. C'est la fin du lock-in.

```bash
mar export --all --output ~/Bureau/tout.mar        # toutes les sessions du store
mar export --session travail --no-media            # une session, médias en empreintes seulement
mar verify ~/Bureau/tout.mar                       # contrôle d'intégrité, n'importe rien
mar import ~/Bureau/tout.mar                       # vérification complète, puis fusion (n'écrase jamais)
```

* **Format** : une archive binaire compressée (conteneur ZIP) : `manifest.json` (version du format, date, sessions et leur tête, médias avec leurs hashs, hash de chaque fichier, hash global), `checkpoints/<session>.jsonl` (l'arbre complet des checkpoints) et `media/` en option. Illisible dans un éditeur de texte. Un sceau global couvre chaque octet : un seul octet modifié, n'importe où, et l'import est refusé.
* **Médias** : un message peut référencer une image ou un son par son SHA-256 (`marMediaMessage`, `MARMediaStore`). À l'export, vous choisissez d'inclure les fichiers (plus lourd) ou seulement leurs hashs (plus léger). À l'import, chaque média est cherché par hash sur l'appareil, puis extrait du fichier, sinon signalé « manquant » : l'IA sait qu'il a existé, mais ne peut pas l'afficher. Aucun adaptateur n'attache encore de média automatiquement.
* **Tout l'historique** : `--all` (ou la case de l'application) parcourt tous les onglets scellés du store, chaque session gardant son arbre de checkpoints intact. Ordre de grandeur : le texte se compresse bien, environ 10 à 15 Mo pour 10 000 messages est une attente raisonnable, à mesurer sur vos données.
* **L'import n'écrase jamais.** Les sessions nouvelles sont ajoutées, celles que le fichier prolonge sont prolongées, une copie locale déjà plus avancée est conservée. Si une même session a deux historiques différents, c'est un **conflit** : l'identifiant de session fait partie du hash de chaque checkpoint, on ne peut donc pas la renommer ; vous gardez votre version locale (celle du fichier est ignorée) ou vous annulez tout l'import.
* **Ce qu'un fichier valide prouve, et ce qu'il ne prouve pas.** Il prouve que le fichier est cohérent et intact depuis son écriture. Il ne prouve pas que c'est l'historique que vous avez réellement tenu : on peut en fabriquer un autre, entièrement cohérent. Notez la tête de vos sessions ailleurs (ou ancrez-la) et comparez avec `mar verify --head <session>=<hash>`.

## Démarrage rapide

```bash
mar ingest contrat.pdf notes.md                       # sceller des documents (bibliothèque lib-default)
mar chat --model llama3.2 "Que dit la clause 4 ?"     # Ollama + mémoire + documents
mar proxy --port 8080 --window-size 4000              # proxy compatible OpenAI (OPENAI_API_KEY lue dans l'environnement)
mar proxy --ollama                                    # idem, devant Ollama local (sans clé)
npm run app                                           # application web locale (onglets Conversation / Mémoire / Proxy)
```

### Le proxy

Pointez un client compatible OpenAI vers `http://localhost:8080/v1` (ou `http://localhost:8080/s/<nom>/v1` pour une session nommée, utile aux clients sans champ d'en-têtes).

* Le proxy ne touche qu'à `messages`. `tools`, `tool_choice`, `functions`, `function_call`, `response_format`, `stream_options` et tous les autres champs passent tels quels. Les images et l'audio du **tour courant** passent intacts ; les autres routes `/v1/*` (modèles, embeddings, audio...) sont relayées sans interprétation.
* **Streaming** : le flux SSE est relayé morceau par morceau, sans tampon ; une copie est lue pour sceller la réponse finale. Un client qui se déconnecte en cours de flux ne scelle rien.
* **Cache de préfixe.** OpenAI et Anthropic mettent en cache le *début* d'une requête. Le contexte est donc construit en deux parties : un **préfixe stable** (système + historique en blocs alignés, identique d'un tour à l'autre, qui ne grandit que quand un bloc se complète), puis une **partie variable** (derniers échanges, passages du RAG, votre question). Le RAG ne touche jamais au préfixe. `--cache-control` ajoute `cache_control: {type: "ephemeral"}` sur son dernier message pour les amonts de type Anthropic (non validé contre un vrai point d'accès Anthropic ; ne pas l'activer pour OpenAI).
* La mémoire est celle de MAR : l'historique que le client renvoie est remplacé par le contexte vérifié. Une conversation dont des tours *précédents* contiennent des images ou des appels d'outils est transmise intacte et non mémorisée (`x-mar-passthrough` en donne la raison), plutôt que de les perdre en silence (`nonTextHistory: 'drop'` change ce choix).
* **Sécurité** : écoute 127.0.0.1 seulement, refuse les en-têtes `Host` étrangers, exige `application/json`, ne répond au pré-vol CORS que pour les origines listées. Avec une clé d'API configurée, ajoutez `MAR_ACCESS_TOKEN`, sinon tout programme local peut dépenser votre clé. HTTP en clair, sans TLS.

## Limites honnêtes

* **Le store est sur disque** (`MARDiskStore` : `index.jsonl`, `checkpoints/`, `content/`, lecture à la demande, RAM bornée ; mesuré par `npm run bench:disk` : 100 000 messages, RAM du store d'environ 0,4 Mo après une lecture vérifiée de la fin, environ 3 Mo après lecture de tout l'historique). Il est **mono-écrivain** : un seul processus à la fois par dossier. La première vérification d'une très longue chaîne lit une fois chaque checkpoint (O(profondeur)) ; les tours suivants sont en O(1).
* **Le RAG par défaut est basique** : plein texte lexical (SQLite FTS5 via le module intégré `node:sqlite`, Node ≥ 22.5, encore signalé expérimental). Il ne trouve pas les synonymes. Branchez un RAG vectoriel via `MAR_RAG_Interface` pour du sémantique.
* **L'ingestion PDF est minimale** : PDF texte, non chiffrés, polices ordinaires. Les PDF scannés, chiffrés ou à encodage de police particulier sont refusés avec un message clair, jamais ingérés en charabia.
* **Le proxy est en HTTP local, sans TLS**, et ne couvre que l'API *chat completions* d'OpenAI (ni l'API native d'Anthropic, ni *responses*). Il est testé contre un faux OpenAI au niveau du protocole (JSON, SSE, outils, images, erreurs) ; il n'a pas été validé ici sur de vraies sessions Chatbox, Open WebUI ou Cursor. Certains clients hébergés appellent l'API depuis leurs propres serveurs et ne peuvent donc pas atteindre `localhost`.
* **MAR prouve la cohérence, pas la vérité.** Une chaîne prouve qu'un état n'a pas été altéré ; elle n'authentifie pas son auteur sans signature (Ed25519) ou ancrage externe.
* Synchronisation entre appareils, révocation et licences : hors périmètre.
