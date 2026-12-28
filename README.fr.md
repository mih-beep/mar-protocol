# MAR — Memory Absolute Recall
[![GitHub tag](https://img.shields.io/github/v/tag/mih-beep/mar-protocol?label=tag&color=10b981)](https://github.com/mih-beep/mar-protocol/releases)
[![npm](https://img.shields.io/npm/v/mar-protocol?label=npm&color=10b981)](https://www.npmjs.com/package/mar-protocol)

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

![Architecture MAR](docs/diagrams/architecture.svg)

## Comment ça marche ?

Trois rôles distincts. Les confondre est le malentendu le plus fréquent.

* **Le RAG est le bibliothécaire (une commodité).** Il choisit *quels* passages semblent pertinents. MAR en fournit un sans configuration (SQLite FTS5, classement BM25, lexical : il trouve des mots, pas des synonymes) et accepte n'importe quel autre via `MAR_RAG_Interface`. Les hashs de MAR ne guident pas la recherche.
* **MAR est le notaire (cryptographique).** Chaque message est scellé dans un checkpoint chaîné par SHA-256 et arbre de Merkle. Quoi que renvoie le bibliothécaire, MAR relit l'original scellé, le compare à sa preuve et refuse un passage qui ne correspond pas, qui vient d'une autre session ou qui n'a pas de référence. L'unité de vérification est le **message entier**, jamais un fragment.
* **Le curseur est le budget.** `windowSize` (4 000 tokens par défaut, de 256 à 10 000 000) est la quantité de texte envoyée au modèle à chaque tour. C'est un réglage de coût, de latence et de mémoire ; l'application avertit quand il risque de saturer votre RAM.

![Le cycle de MAR](docs/diagrams/cycle.svg)

## Pourquoi borner la fenêtre ?

Une fenêtre bornée est un budget, pas un handicap. Envoyer moins de texte coûte moins de prefill, demande un KV cache plus petit et répond plus vite : c'est de l'arithmétique (benchmarks du README anglais, mesurés sur un Celeron N4020).

Il y a aussi un argument de qualité, à manier avec prudence. Les études sur les longs contextes (par exemple Liu et al., 2023, *Lost in the Middle*) montrent qu'un modèle exploite parfois moins bien ce qui se trouve au milieu d'un prompt très long que ce qui est à ses extrémités, et qu'un long prompt contient aussi plus de texte hors sujet qui rivalise pour l'attention. L'effet dépend du modèle et de la tâche, et les modèles récents en souffrent moins. L'affirmation de MAR reste donc modeste : **si la sélection est bonne, un prompt court fait des bons messages est souvent aussi utile qu'un prompt énorme fait de tout, pour beaucoup moins de calcul.** Un tour complet (question + prefill + décodage) tient très souvent dans 4 000 à 32 000 tokens. Les tâches qui ont vraiment besoin de tout d'un coup (résumer un livre de 300 pages en une passe) demandent une fenêtre plus grande : déplacez le curseur et mesurez sur votre cas.

MAR ne rend pas un modèle plus intelligent. Il rend ce que le modèle lit plus petit, vérifiable et moins cher.

![Complexité — O(N²) vs O(N)](docs/diagrams/complexity.svg)

> **Note sur le ratio.** Le graphique montre la croissance théorique du ratio
> sans plafond de fenêtre. En pratique, la fenêtre native du modèle (128k)
> plafonne le coût par tour : au-delà de 128k tokens, un modèle sans MAR
> tronque ou résume au lieu de relire tout. Le ratio pratique plafonne à
> ~32× (128k ÷ 4k). Le graphique montre pourquoi le bornage compte, pas une
> promesse de croissance illimitée.

![Fenêtre active vs archive](docs/diagrams/window-vs-archive.svg)

## Flux utilisateur

1. **Ingestion** : `mar ingest contrat.pdf` (txt, md, PDF texte simple) découpe le fichier en passages, scelle chacun (hash par passage, racine de Merkle par checkpoint) dans une bibliothèque.
2. **Sélection (RAG)** : à chaque question, le bibliothécaire propose des passages ; les derniers messages sont gardés.
3. **Vérification (MAR)** : chaque passage est relu depuis le store scellé et vérifié, dans les seules bibliothèques autorisées pour la session.
4. **Calcul (modèle)** : seul le contexte vérifié et borné est envoyé. La réponse est scellée.

## Cas d'usage

* **Individuel** : des mois de conversation avec un modèle local, une bibliothèque de documents personnelle, un fichier `.mar` à sauvegarder ou à emporter sur un autre ordinateur.
* **Entreprise** : un point d'entrée compatible OpenAI devant n'importe quel modèle cloud ; plusieurs agents (un médecin, un avocat) avec mémoires, fenêtres et bibliothèques séparées sur le même store disque ; une trace vérifiable de ce que chaque agent a vu.
* **État / souveraineté** : une mémoire qui reste sur des disques locaux, vérifiable hors ligne, portable sans format propriétaire (voir le fichier `.mar`).

![Boîte de verre](docs/diagrams/glass-box.svg)

![Chaînes multi-agents](docs/diagrams/multi-agent.svg)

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
* **Ce qu'un fichier valide prouve, et ce qu'il ne prouve pas.** Seul, il prouve que le fichier est cohérent et intact depuis son écriture. Il ne prouve pas que c'est l'historique que vous avez réellement tenu : SHA-256 est public, on peut fabriquer un autre fichier entièrement cohérent en recalculant tous les hashs. La section suivante ferme cette porte avec une clé secrète (signature, HMAC) et un repère extérieur (ancre).

### Rendre le `.mar` infalsifiable : signature, HMAC, ancre

```bash
mar keygen --out macle                                   # macle.key (privée, mode 600) + macle.pub
mar export --all --sign-key macle.key --anchor -o memoire.mar
mar verify memoire.mar --trusted-key macle.pub --anchor memoire.anchor
mar import memoire.mar --trusted-key macle.pub --anchor memoire.anchor
```

* **Signature Ed25519.** L'export signe le sceau global, qui couvre chaque fichier, la tête de chaque session, la date et le nom de l'agent. La clé publique voyage dans le fichier, mais une clé trouvée *dans* un fichier ne prouve pas qui la détient : le fichier n'est considéré comme le vôtre que si vous fournissez la clé publique que vous connaissez (`--trusted-key`). Avec une clé de confiance, un fichier non signé, signé par un tiers ou dont la signature a été retirée est refusé : un attaquant qui refabrique toute une histoire cohérente ne peut pas produire votre signature. Sans `--trusted-key`, `mar verify` le dit : la signature prouve la cohérence, pas l'auteur. La clé privée n'est jamais écrite dans le fichier ; `mar keygen` la crée en mode 600 et n'écrase rien, et `--sign-key` refuse un fichier de clé lisible par d'autres utilisateurs (ou variable `MAR_SIGNING_KEY`).
* **HMAC (mode régulé).** `MAR_HMAC_KEY=<32 octets min.> mar export --hmac ...` ajoute un HMAC-SHA256 du sceau ; `mar verify --hmac` l'exige. Utile quand les deux parties partagent un secret sans gérer de paires de clés. Il prouve que quelqu'un qui possède la clé a écrit le fichier, sans distinguer les détenteurs entre eux.
* **Ancre externe.** `--anchor` (ou `mar anchor fichier.mar`) écrit un petit fichier texte avec la tête de chaque session et le SHA-256 du `.mar`. Gardez-le là où le détenteur du fichier ne peut pas le réécrire. `mar verify --anchor` refuse alors : un **retour en arrière** (ancien fichier valide : il s'arrête avant la tête ancrée), une **troncature** (une session ancrée manque) et un **historique différent** (la tête ancrée n'est pas dans la chaîne, même parfaitement cohérente). Un fichier qui *prolonge* l'ancre est accepté ; `--strict-anchor` exige les octets exacts. `--head <session>=<hash>` fait le même contrôle pour une tête notée à la main.
* **Horodater l'ancre.** Une ancre prouve *quoi*, pas *quand*, tant qu'un tiers ne l'a pas horodatée. Avec les outils RFC 3161 standard : `openssl ts -query -data memoire.anchor -sha256 -cert -no_nonce -out memoire.tsq`, envoyez le `.tsq` à une autorité d'horodatage de confiance (`curl -H 'Content-Type: application/timestamp-query' --data-binary @memoire.tsq <URL de l'autorité> -o memoire.tsr`), gardez le `.tsr` et vérifiez plus tard avec `openssl ts -verify -data memoire.anchor -in memoire.tsr -CAfile <certificats de l'autorité>`. S'envoyer l'ancre par e-mail ou la déposer dans un dépôt donne une date plus faible (celle du serveur de messagerie ou de la forge). MAR ne fournit pas de client d'horodatage, et ces commandes n'ont pas été exécutées ici contre une vraie autorité.
* **Durcissement du conteneur.** Le lecteur refuse : chemins avec `..` ou absolus, entrées en double, en-têtes locaux contredisant le répertoire central, octets non décrits, octets parasites avant ou après, rapports de compression anormaux (`maxRatio` réglable), contenus démesurés, JSON non canonique (clés en double, texte réordonné ou re-espacé) et sessions en double. Pour `.mar`, les tests de sécurité modifient un échantillon déterministe d'octets et échantillonnent les points de troncature. Les boucles exhaustives octet par octet et longueur par longueur concernent actuellement les snapshots JSON de `MARStorage` ; le décodeur `.kvc` teste chaque octet de son enveloppe. Il ne s'agit donc pas d'un test exhaustif de chaque bit d'un fichier `.mar`.
* **Ce que cela ne donne pas.** Une signature prouve seulement qu'une clé a signé. Si la clé privée fuit, la signature ne vaut plus rien pour la confiance ; `mar revoke` enregistre une révocation signée, pour que les fichiers signés par cette clé soient refusés à l'usage. Le journal de révocation n'est aussi fiable que l'autorité qui le signe. Un vieux fichier valablement signé reste valide : le retour en arrière n'est détecté que face à une ancre ou une tête que vous avez gardée, ou par le store local à l'import. La date du fichier (`exportedAt`) est l'horloge du signataire.

## Démarrage rapide

```bash
mar ingest contrat.pdf notes.md                       # sceller des documents (bibliothèque lib-default)
mar chat --model llama3.2 "Que dit la clause 4 ?"     # Ollama + mémoire + documents
mar proxy --port 8080 --window-size 4000              # proxy compatible OpenAI (OPENAI_API_KEY lue dans l'environnement)
mar proxy --ollama                                    # idem, devant Ollama local (sans clé)
npm run app                                           # application web locale (onglets Conversation / Mémoire / Proxy)
```

### Le proxy

Pointez un client compatible OpenAI vers `http://localhost:8080/v1` (ou `http://localhost:8080/s/<nom>/v1` pour une session nommée, utile aux clients sans champ d'en-têtes). Le même proxy parle aussi l'API **Anthropic native** et l'API **Gemini native**, sur la même mémoire :

```bash
export MAR_ANTHROPIC_API_KEY=sk-ant-...  GEMINI_API_KEY=...
mar proxy --anthropic --gemini                 # OpenAI + Anthropic + Gemini sur un seul port
mar proxy --anthropic --no-openai              # Anthropic seul
```

* **OpenAI** : `POST /v1/chat/completions` (URL de base `http://localhost:8080/v1`). **Anthropic** : `POST /v1/messages` (URL de base `http://localhost:8080`, le SDK ajoute `/v1/messages`). **Gemini** : `POST /v1beta/models/<modèle>:generateContent` et `:streamGenerateContent` (URL de base `http://localhost:8080`).
* **Anthropic.** `system` reste un champ de premier niveau transmis tel quel ; `messages` est remplacé par le contexte MAR en blocs typés ; `max_tokens`, `tools`, `tool_choice`, `thinking`, `metadata` et tout autre champ passent. Une boucle d'outils est reconnue (un `tool_result` n'est pas une nouvelle question) : le tour courant est transmis intact et seule la réponse finale en texte est scellée. Les événements SSE (`message_start` … `message_stop`) sont relayés au fil de l'eau. **Cache :** `cache_control: {type: "ephemeral"}` est posé sur le dernier bloc du préfixe stable, jamais sur la partie variable ; si votre requête porte déjà quatre points de cache, MAR n'en ajoute aucun (l'API en accepte quatre). Désactivable : `upstreams.anthropic.cacheControl: false`. Anthropic ne met en cache qu'au-delà d'une longueur minimale dépendant du modèle : en dessous, la marque est ignorée. Les blocs de réflexion et les réponses `refusal` / `pause_turn` ne sont pas scellés.
* **Gemini.** `systemInstruction` (ou `system_instruction`), `generationConfig`, `safetySettings`, `tools`, `toolConfig` passent ; `contents` est remplacé par le contexte MAR (rôles `user` / `model`). Le flux fonctionne avec `alt=sse` et avec le flux « tableau JSON ». La clé peut être dans `x-goog-api-key` ou `?key=` ; si le proxy a sa propre clé, elle remplace la vôtre, URL comprise. Gemini n'a pas de `cache_control` : son cache automatique de préfixe profite du préfixe stable, rien n'est ajouté. Une requête avec `cachedContent` est transmise intacte.
* **Mêmes règles partout.** Historique avec images, pièces jointes ou appels d'outils : transmis intact et non mémorisé (`x-mar-passthrough`) ; images et outils du tour courant : intacts ; erreurs de l'amont relayées telles quelles, rien de scellé ; client qui coupe le flux : rien de scellé ; une seule mémoire pour les trois dialectes.
* **Non validé contre les vrais services.** Les trois dialectes sont testés contre des faux amonts qui imitent les formats documentés (JSON, SSE, outils, images, marques de cache, erreurs). Faites votre propre test de réception contre les vrais points d'accès Anthropic et Gemini avant de vous y fier.

* Le proxy ne touche qu'à `messages`. `tools`, `tool_choice`, `functions`, `function_call`, `response_format`, `stream_options` et tous les autres champs passent tels quels. Les images et l'audio du **tour courant** passent intacts ; les autres routes `/v1/*` (modèles, embeddings, audio...) sont relayées sans interprétation.
* **Streaming** : le flux SSE est relayé morceau par morceau, sans tampon ; une copie est lue pour sceller la réponse finale. Un client qui se déconnecte en cours de flux ne scelle rien.
* **Cache de préfixe.** OpenAI et Anthropic mettent en cache le *début* d'une requête. Le contexte est donc construit en deux parties : un **préfixe stable** (système + historique en blocs alignés, identique d'un tour à l'autre, qui ne grandit que quand un bloc se complète), puis une **partie variable** (derniers échanges, passages du RAG, votre question). Le RAG ne touche jamais au préfixe. `--cache-control` ajoute `cache_control: {type: "ephemeral"}` sur son dernier message pour les amonts de type Anthropic (non validé contre un vrai point d'accès Anthropic ; ne pas l'activer pour OpenAI).
* La mémoire est celle de MAR : l'historique que le client renvoie est remplacé par le contexte vérifié. Une conversation dont des tours *précédents* contiennent des images ou des appels d'outils est transmise intacte et non mémorisée (`x-mar-passthrough` en donne la raison), plutôt que de les perdre en silence (`nonTextHistory: 'drop'` change ce choix).
* **Mode clé du client** (`mar proxy --passthrough-auth`) : le proxy ne détient aucune clé fournisseur. L'en-tête `Authorization` (ou `x-api-key`) du client traverse le proxy tel quel et n'est jamais gardé. Si vous définissez aussi `MAR_ACCESS_TOKEN`, le client envoie le jeton du proxy dans l'en-tête `x-mar-access-token`, qui n'est jamais relayé à l'amont. Incompatible avec `--ollama` et avec une clé configurée.
* **Sécurité** : écoute 127.0.0.1 seulement, refuse les en-têtes `Host` étrangers, exige `application/json`, ne répond au pré-vol CORS que pour les origines listées. Avec une clé d'API configurée, ajoutez `MAR_ACCESS_TOKEN`, sinon tout programme local peut dépenser votre clé. HTTP en clair, sans TLS.

## Le dossier d'audit : voir ce que l'IA a lu et répondu

Un checkpoint scelle la question et la réponse, pas le prompt système, ni la sélection du RAG, ni le choix des derniers messages réellement montrés au modèle. Le proxy tient donc un **journal des tours** (`<dir>/turns/<session>.jsonl`, chaîné, lié au checkpoint qui scelle chaque réponse ; `--no-audit-log` le désactive), et le dossier d'audit le rend lisible par un humain, sans JSONL ni ZIP :

```bash
mar export --all --with-audit --sign-key macle.key --anchor -o memoire.mar   # écrit aussi memoire.audit/
mar audit memoire.mar --out revue.audit                                      # depuis un .mar (et le journal, si vous l'avez)
mar audit memoire.mar --verify memoire.audit --trusted-key macle.pub         # régénère et compare octet pour octet
```

Le dossier contient `index.md` (vue d'ensemble, verdict), `session-<id>.md` (tour par tour), `turns/<id>.jsonl` (journal brut) et `audit.manifest.json` (empreintes, signé si vous fournissez une clé). Pour chaque tour : heure, session, modèle, hashs des checkpoints parent et courant ; l'**entrée telle qu'envoyée** (système, historique figé, passages exacts du RAG, derniers messages, tour courant) avec son SHA-256 ; la **sortie** (réponse, appels d'outils) ; un statut *Vérifié / Intègre*, *Rejeté / Altéré* avec la cause, ou *entrée non journalisée*. Les réponses qui demandent un outil sont journalisées à part : MAR ne scelle que les réponses finales en texte.

* **Dérivé, pas cru sur parole.** Le dossier est régénéré depuis le `.mar` et le journal ; `mar audit --verify` reconstruit chaque fichier et compare les octets : un Markdown retouché est détecté même si le manifeste est réécrit. Signez le manifeste et mettez son empreinte dans l'ancre (`--with-audit --anchor` le fait) pour détecter un journal réécrit et re-chaîné en entier.
* **Ce qu'il prouve.** Questions, réponses et ordre = contenu scellé. Pour les tours journalisés : l'entrée enregistrée correspond à son empreinte, est liée au checkpoint, la question et la réponse enregistrées égalent celles scellées, et chaque message de contexte se retrouve dans le contenu scellé.
* **Ce qu'il ne prouve pas.** Que le modèle a reçu exactement ces octets (c'est le registre du proxy, le modèle n'est pas témoin) ; quel modèle a répondu (nom de la requête, aucun checkpoint ne le lie) ; l'heure (horloge locale). Les images sont remplacées par leur hash. Sans signature ni ancre, rien ne dit que le journal est celui qu'a écrit le proxy.

## Note de compatibilité 4.0 (à lire d'abord)

* **MAR 3.x ne relit pas les fichiers `.mar` écrits par la 4.0.** Ils portent `integrityVersion: 4`, que la 3.x ne reconnaît pas : elle les signale comme altérés. Mettez à jour tous les lecteurs vers la 4.0 avant de leur envoyer un fichier 4.0. Les fichiers écrits par les versions 2.x et 3.x restent lisibles par la 4.0, sans migration.
* **« `.mar` vérifié » signifie : en-tête et enveloppe intègres à l'import.** Le blob complet du cache KV n'est décodé qu'au moment où il est réinjecté dans un moteur (voir `docs/KVCACHE.md`). Rien n'est décodé en entier à l'import.
* **Noms de session** : les nouvelles sessions s'écrivent en minuscules. Un client API ou proxy qui crée une session contenant une majuscule reçoit désormais un 400 (`invalid_session`) : c'est une rupture pour ces clients. Les sessions existantes restent lisibles et ne sont jamais renommées. Un nouveau nom qui ne diffère d'un nom existant que par la casse reçoit un 409 (`session_case_collision`). Importer un ancien `.mar` garde ses noms de session ; seule une collision de casse avec une session déjà présente est refusée, avant toute écriture. `mar doctor` liste ces collisions dans le store local et, avec `--app`, dans le store de l'application.

## Nouveautés de la 3.0 (fonctions optionnelles, lire les limites)

### Scellement optionnel du cache KV

`mar seal-kvcache` capture le cache KV d'un document depuis un serveur llama.cpp local (slots), enveloppe les octets du moteur dans une enveloppe MAR, et la lie à l'empreinte du modèle (SHA-256 du GGUF, du template de chat et du préfixe exact). Le cache est **optionnel** : si l'un de ces éléments change, il est ignoré sans erreur et la source est relue. Par défaut, le `.mar` ne stocke que l'empreinte du cache ; l'embarquer est un choix (`mar export --with-kv`, avec un avertissement au-delà de 500 Mo). Le SHA-256 prouve que les octets stockés sont intacts, pas qu'un recalcul donnerait les mêmes octets. vLLM n'est pas pris en charge. Détails, schéma binaire et mesures : [docs/KVCACHE.md](docs/KVCACHE.md).

### Fusion locale, révocation et multi-signature

- `mar sync a.mar b.mar -o fusion.mar` fusionne deux fichiers locaux en un **nouveau** fichier. Il n'écrase jamais une entrée, n'utilise pas le réseau, et demande un choix en cas de conflit.
- `mar export --sign-key k1.key --sign-key k2.key` signe avec plusieurs clés ; `mar verify --trusted-key k1.pub --trusted-key k2.pub --threshold 2` exige deux signatures de confiance distinctes.
- `mar revoke <cle.pub> --authority-key autorite.key` ajoute une révocation chaînée et signée. Un fichier signé par une clé révoquée est refusé à l'usage ; son intégrité n'est pas touchée.

### Horodatage RFC 3161

`mar anchor-tsa memoire.mar --url <tsa>` écrit `memoire.mar.tsr`, et `mar verify memoire.mar --tsa memoire.mar.tsr` le vérifie contre le manifeste. La TSA par défaut est `https://freetsa.org/tsr`, modifiable par `MAR_TSA_URL`. Les jetons ont été vérifiés avec `openssl ts` sur des réponses produites localement ; aucune TSA réelle n'a été interrogée.

### Fenêtre Auto-Intelligente

`--auto-window` sur `mar chat` et `mar proxy` propose une fenêtre de 2k à 32k tokens selon la tâche. Elle propose ; un `--window-size` explicite l'emporte toujours.

### Application Android (compilée en CI ; testée sur un appareil réel, périmètre limité)

`app-android/` est une application Capacitor avec un runtime Node embarqué. Sa logique est testée. L'APK v0.7 se compile en CI, et il a été installé et lancé sur un appareil Android réel le 18 décembre 2026. Ce test ne couvre que ceci : l'app s'ouvre, le proxy démarre, et le RAG Léger (SQLite FTS5) est actif. Pas encore testés : un échange réel avec un modèle, les statistiques, et un export puis un import `.mar` réels. Voir [app-android/README-android.md](app-android/README-android.md).

#### APK complet (RAG sémantique embarqué)

L'APK de publication doit embarquer le modèle sémantique local : la CI le télécharge pendant le build avec `app-android/scripts/fetch-model.mjs`, et le build échoue s'il manque. Cette étape n'a pas encore été exécutée sur GitHub Actions, et le fonctionnement sur appareil n'est pas vérifié. Taille attendue : environ 280 Mo (estimation, à confirmer dans le journal CI). Voir [app-android/README-android.md](app-android/README-android.md).

#### Télécharger l'APK (version de test)

Un tag `android-v*` (par exemple `android-v0.1`) lance `.github/workflows/android.yml`. Le workflow compile un APK de débogage et le joint à la release GitHub de ce tag, marquée « pré-version ». C'est une version de test, non signée pour une diffusion.

Commande pour déclencher la compilation :

```bash
git tag -a android-v0.1 -m "APK de test" && git push origin android-v0.1
```

Clients compatibles : l'application fait tourner le proxy sur l'appareil lui-même (`http://127.0.0.1:8080/v1`, API compatible OpenAI). Tout client de cet appareil configuré avec une URL de base compatible OpenAI peut s'y connecter. L'APK n'intercepte rien. L'interception des applications Claude, ChatGPT ou Gemini sur Android (VPN et autorité de certification) est prévue au plus tôt pour la v3.2.

Compilé par la CI sur le tag `android-v0.7`. Installé et testé sur un appareil Android réel le 18 décembre 2026, dans le périmètre indiqué ci-dessus. L'écran « En chiffres » reste vide jusqu'au premier échange avec un modèle.

#### Télécharger l'app desktop (version de test)

`app-desktop/` fait tourner la même interface que `npm run app` dans une fenêtre Electron, sur Linux, Windows et macOS. Le serveur tourne dans l'application, sur `127.0.0.1` seulement. Un tag `desktop-v*` (par exemple `desktop-v0.1`) lance `.github/workflows/desktop.yml`. Le workflow produit une AppImage et un deb (Linux), un installeur NSIS (Windows) et un dmg (macOS), puis les joint à la release GitHub de ce tag, en pré-version. Les installeurs ne sont pas signés : Windows peut afficher un avertissement SmartScreen et macOS peut bloquer l'application. Pour lancer depuis les sources, voir [app-desktop/README-desktop.md](app-desktop/README-desktop.md).

```bash
git tag -a desktop-v0.1 -m "Application de bureau de test" && git push origin desktop-v0.1
```

État : le workflow desktop est vert sur le tag `desktop-v0.6` (v4.1.3) et produit les installeurs. Chaque installeur n'a pas été testé sur tous les systèmes.

#### iOS : non officiellement supporté

Le plugin Node de Capawesome supporte iOS (via Swift Package Manager) : un portage est donc techniquement possible. Il n'est pas fourni ici. Distribuer sur iOS passe par l'App Store : 99 $ par an, la revue d'Apple, la justification de l'exécution d'un runtime Node embarqué, et pas d'installation simple comme l'APK Android (les testeurs ont besoin d'un compte développeur ou de TestFlight). Aucun compte développeur Apple n'a été créé. Décision : Android et desktop suffisent pour l'instant. Les forks iOS sont bienvenus : la spécification du protocole suffit pour écrire un client compatible. Voir [docs/PROTOCOL.md](docs/PROTOCOL.md).

#### Extension navigateur : MAR Observateur (expérimentale, observation seule)

`extension/` est une extension Manifest V3. Elle observe la dernière question et réponse de claude.ai, chatgpt.com et gemini.google.com une fois la réponse terminée, et scelle chaque échange dans une chaîne de hachages SHA-256 conservée dans le navigateur. Elle n'envoie rien, ne réécrit aucune requête et ne réduit ni les tokens ni les quotas. La chaîne n'est pas signée : elle montre qu'un journal n'a pas été modifié, pas qui l'a écrit. Ses sélecteurs de page ne sont pas vérifiés et elle n'a pas tourné dans un vrai navigateur. Vérifiez un export hors navigateur avec `node extension/tools/verify-journal.mjs <fichier>`. Détails et limites : [extension/README.md](extension/README.md).

## RAG sémantique (optionnel : modèle local ou Ollama)

MAR peut retrouver des passages par le sens, et plus seulement par les mots. Le moteur par défaut est un modèle local, `multilingual-e5-small` (environ 118 Mo, ONNX, sans réseau), qui tourne sur votre ordinateur. Sur Android, il n'est pas encore vérifié (voir Limites honnêtes). [Ollama](https://ollama.com) reste disponible en option avancée, avec votre propre serveur. C'est désactivé par défaut : tant qu'aucun moteur n'est activé, la recherche par mots reste en place. Chaque passage retrouvé est vérifié contre le message scellé avant d'être présenté. Voir [docs/RAG.md](docs/RAG.md) pour la configuration et les limites.

## Language / Langue

L'application MAR (et l'app desktop, qui affiche la même page) existe en **français** et en **anglais**, et dans rien d'autre pour l'instant. Au premier lancement, elle suit la langue du navigateur : français si elle commence par `fr`, anglais sinon. Vous la changez dans **Réglages** (en bas de la barre latérale gauche, en mode débutant comme en mode expert). Le choix est gardé dans le navigateur, et la page se recharge pour l'appliquer.

Portée, précisément :
- Traduit : chaque texte de la page, les messages qu'elle affiche, la description des moteurs de recherche, et les erreurs signalées par le serveur. Le serveur envoie un `code` stable à côté de son message français, et la page traduit ce code.
- Pas encore traduit : les messages issus des vérifications d'intégrité du SDK MAR (une chaîne altérée, par exemple) et les détails techniques qu'ils citent. L'application Android a sa propre interface, toujours en français seulement. Les autres fichiers de documentation restent tels quels.
- L'API garde le champ `error` en français pour les appelants existants ; les nouveaux peuvent utiliser `code` et `kind`.

## Limites honnêtes

* **L'extension navigateur n'a pas tourné dans un vrai navigateur.** Ses sélecteurs de page sont non vérifiés (`extension/adapters.js`), et le journal scellé est stocké en clair dans le profil du navigateur. Sa logique et ses garde-fous ne sont testés que sous Node.

* **La recherche sémantique sur Android n'est pas vérifiée.** Le modèle local est embarqué dans l'APK, mais son moteur (`@huggingface/transformers` via `onnxruntime-node`, un binaire natif) n'a pas été chargé sur un téléphone. La recherche par mots (FTS5) reste active.

* **Le store est sur disque** (`MARDiskStore` : `index.jsonl`, `checkpoints/`, `content/`, lecture à la demande, RAM bornée ; mesuré par `npm run bench:disk` : 100 000 messages, RAM du store d'environ 0,4 Mo après une lecture vérifiée de la fin, environ 3 Mo après lecture de tout l'historique). Il est **mono-écrivain** : un seul processus à la fois par dossier. La première vérification d'une très longue chaîne lit une fois chaque checkpoint (O(profondeur)) ; les tours suivants sont en O(1).
* **Le RAG par défaut est basique** : plein texte lexical (SQLite FTS5 via le module intégré `node:sqlite`, Node ≥ 22.5, encore signalé expérimental). Il ne trouve pas les synonymes. Branchez un RAG vectoriel via `MAR_RAG_Interface` pour du sémantique.
* **L'ingestion PDF est minimale** : PDF texte, non chiffrés, polices ordinaires. Les PDF scannés, chiffrés ou à encodage de police particulier sont refusés avec un message clair, jamais ingérés en charabia.
* **Le proxy est en HTTP local, sans TLS**, et couvre les API *chat completions* (OpenAI), *messages* (Anthropic) et *generateContent* (Gemini) ; pas l'API *responses* d'OpenAI, ni les lots Anthropic, ni le cache explicite de Gemini. Il est testé contre des faux au niveau du protocole ; il n'a pas été validé ici contre les vrais services, ni sur de vraies sessions Chatbox, Open WebUI ou Cursor. Certains clients hébergés appellent l'API depuis leurs propres serveurs et ne peuvent donc pas atteindre `localhost`.
* **MAR prouve la cohérence, pas la vérité.** Une chaîne prouve qu'un état n'a pas été altéré. L'auteur demande une signature vérifiée contre une clé que vous connaissez (`--trusted-key`), la fraîcheur une ancre gardée ailleurs, la date un horodatage tiers. Rien de tout cela ne dit que les réponses du modèle sont justes.
* **Le dossier d'audit est un registre, pas un témoin** : le nom du modèle est celui de la requête, l'entrée est ce que le proxy déclare avoir envoyé.
* **La synchronisation est locale.** `mar sync` fusionne deux fichiers sur une même machine ; il n'y a pas de synchronisation réseau entre appareils. La révocation enregistre la date déclarée par l'autorité : retirer les dernières lignes du journal ne se voit pas sans ancre externe. La licence est hors périmètre.
* **Le scellement du cache KV n'est pas validé sur un vrai serveur llama.cpp ni sur un vrai modèle** (seulement contre un faux serveur dans la suite de tests). vLLM n'est pas pris en charge. L'interrupteur « KV Cache » de l'application Android et l'option `kvAccel` du proxy n'ont aucun effet tant qu'un moteur n'expose pas son cache.
