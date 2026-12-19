# Changelog

Le format suit [Keep a Changelog](https://keepachangelog.com/fr/1.1.0/). Les versions suivent le [versionnement sémantique](https://semver.org/lang/fr/).

## [4.1.3] — 2026-12-19

### Correctifs
- ONNX : device `cpu` par défaut (le build Node de transformers refuse `wasm`), `MAR_EMBED_DEVICE` reste la surcharge
- Desktop : métadonnées paquet (`homepage`, `author.email`, `linux.maintainer`, `desktopName`) → `.deb` construit

## [4.1.2] — 2026-12-18

### Correctifs
- `server.close()` ferme l'index SQLite immédiatement (cause des 26 EBUSY Windows sur `rag/index.sqlite` au nettoyage)
- Test non-régression Linux (vérifie le fd via `/proc/self/fd` juste après `close()`)
- Le hook `server.on('close')` reste en place (idempotent)

## [4.1.1] — 2026-12-18

### Correctifs
- CI : typecheck `HandlerEnv` (modelDir) corrigé
- CI : bundle ONNX ajouté (fetch-model + workflow + docs)
- deps: `@huggingface/transformers` en devDependencies

## [4.1.0] — 2026-12-18

### Sémantique ONNX embarqué
- Modèle local `multilingual-e5-small` (environ 118 Mo, ONNX quantifié q8, 384 dimensions, hors ligne) : moteur sémantique par défaut, sur le bureau et dans l'APK. Ollama reste possible, en option avancée.
- Bureau : le dialogue propose « Local (recommandé) » et « Ollama (avancé) ». Dossier du modèle : `MAR_ONNX_MODEL_DIR`, sinon `<données>/models/multilingual-e5-small`.
- APK : `prepare-node` copie le moteur, la fermeture de `@huggingface/transformers`, le WebAssembly et le modèle (avec un manifeste à SHA-256). Sans modèle, le mode reste grisé et la recherche par mots fonctionne. Bouton **Indexer**, progression et statistiques.
- CI Android : le workflow télécharge le modèle (`app-android/scripts/fetch-model.mjs`, commit résolu, empreinte LFS quand l'API la fournit), le copie avec `MAR_REQUIRE_MODEL=1`, contrôle le moteur copié et l'APK produite (`verify-engine.mjs`), et échoue si le modèle manque. Non exécuté sur GitHub Actions à ce stade.
- Aucun appel réseau : `allowRemoteModels = false`. Un SHA épinglé qui ne correspond pas refuse le modèle.
- Le point d'entrée du SDK exporte le moteur sémantique (ajout additif, aucun nom retiré).

### Ajouté
- Recherche sémantique par Ollama : modes Sémantique et Mots + sens (fusion RRF, k = 60). Le mode Classique (FTS5) reste le défaut : sans Ollama configuré, rien ne change. Voir `docs/RAG.md`.
- Index vectoriel JSONL par onglet, avec l'empreinte du moteur : un changement de modèle invalide l'index au lieu de le mélanger.
- Vérification MAR de chaque passage retrouvé (extrait exact, empreintes) : un passage modifié est refusé et compté.
- Interface : dialogue de configuration Ollama (test, enregistrement, indexation avec progression) et routes `/api/rag/embeddings/*`.
- Adaptateur ONNX local, testé avec un moteur factice et, quand le paquet et le modèle sont présents, avec un test réel (`tests/embeddings-onnx-real.test.ts`, ignoré sinon).

### Limites
- Pas encore testé contre un vrai Ollama, ni avec le moteur ONNX réel sur un appareil.
- Le WebAssembly dans la WebView Android, la taille réelle de l'APK et le temps d'indexation sur téléphone ne sont pas mesurés.
- L'étape de modèle du workflow CI n'a pas encore été exécutée sur GitHub Actions. La taille réelle de l'APK (estimée à 280 Mo) et le chargement sur appareil ne sont pas mesurés.

### Non modifié
- Le module `src/rag-local.ts` (FTS5) n'a pas changé. Le SDK reste en 4.0.0.

## [4.0.0] — 2026-12-17

### Modifié (format : rupture pour les lecteurs antérieurs à 4.0.0)
- Les nouveaux fichiers `.mar` portent `integrityVersion: 4`. L'empreinte globale couvre désormais chaque champ sémantique du manifeste : `sessions[].head.depth`, `sessions[].linked`, `media[].mime`, `media[].name`. Auparavant ces champs pouvaient être modifiés sans alerte.
- Lecture : les fichiers v2 et v3 gardent l'algorithme historique, sans migration. Un fichier v4 dont on retire `integrityVersion` est refusé (rétrogradation). Une version d'intégrité inconnue donne un message « mettez MAR à jour ».
- Limite de compatibilité : MAR 3.x ne relit pas les fichiers v4. Il les signale comme altérés, faute de reconnaître la nouvelle empreinte. Les fichiers v2 et v3 restent lisibles par toutes les versions.
- Cache KV : enveloppe v3 portant une empreinte de la configuration d'exécution (longueur de contexte, RoPE, LoRA, format KV, options). Une enveloppe v2 reste lisible mais n'est plus réinjectée. Le cache KV est décodé en entier à l'injection, pas à l'import.
- Sessions : les nouvelles sessions s'écrivent en minuscules. Les sessions existantes restent lisibles et ne sont pas renommées.
- **Rupture (clients API et proxy)** : créer une session dont le nom contient une majuscule (`Alice`) est refusé. `POST /api/chat` et le proxy répondent 400 (`invalid_session`) ; une création en collision de casse avec une session existante répond 409 (`session_case_collision`). Un client qui créait des sessions en majuscules doit passer aux minuscules. Les sessions déjà existantes restent utilisables avec leur nom d'origine.
- Import d'un `.mar` : une session au nom ancien en casse mixte est acceptée telle quelle. Seule une collision de casse avec une session déjà présente est refusée, avant toute écriture (import annulé, rien de modifié).

### Sécurité
- Lecture v4 stricte : un champ inconnu (manifeste, session, média, cache KV) ou un type invalide est refusé avant tout calcul d'empreinte.
- Fichiers `.mar`, export et audit créés en 0600 sous POSIX.
- Décompression ZIP stricte : un flux deflate suivi d'octets non déclarés est refusé.
- Application : `script-src 'self'`, sans `'unsafe-inline'`. Le script de la page est servi depuis `app/public/app.js`.
- Sessions : `SESSION_RE` est définie une seule fois (`src/portable.ts`). Une nouvelle session en collision de casse avec une session existante est refusée à la création ; rien n'est renommé.

### Ajouté
- `--passthrough-auth` (`mar proxy`, option `passthroughAuth`) : le proxy ne garde aucune clé fournisseur ; la clé du client traverse telle quelle. Avec `MAR_ACCESS_TOKEN`, le jeton passe par `x-mar-access-token`, jamais relayé à l'amont. Incompatible avec `--ollama` et avec une clé configurée.
- Extension navigateur `extension/` (« MAR Observateur », Manifest V3, expérimentale) : observation locale de quatre sites, sceau SHA-256 de chaque échange, export et vérification hors navigateur (`extension/tools/verify-journal.mjs`). Aucun réseau, aucune réécriture de requête. Non testée dans un navigateur réel.
- Application Android : workflow `.github/workflows/android.yml` (APK de débogage joint à la release d'un tag `android-v*`, non exécuté ici) et script `apply:overlay`.
- `mar doctor [--dir] [--app]` : lecture seule. Signale les sessions dont les noms ne diffèrent que par la casse, dans le store local et dans le store de l'application (`sessions.json`), avec code de sortie 1 si collision ou si `sessions.json` est illisible ou relu depuis `.bak`.

### Corrigé
- Archive d'audit : entrées écrites dans un ordre fixé (tri par point de code), quel que soit l'ordre renvoyé par le système de fichiers.
- Cache KV : un `loadState` raté remet le moteur à zéro (`resetState`) avant tout autre prefill.
- Tests : le test CORS/IPv6 est sauté proprement si `::1` n'est pas disponible au lieu d'échouer.

## [3.0.0] - 2026-12-16

### Ajouté

- **Cache KV scellé** (`src/kvcache.ts`) : enveloppe « MAR-KV » version 2 (magie, longueur d'en-tête en big-endian, en-tête JSON canonique, blob du moteur, SHA-256 final). Empreinte du modèle = SHA-256 du GGUF, du template de chat et du préfixe exact. `marKvCapture`, `marKvResume`, `marKvDecide` (ne lève jamais), `MARKVStore`. Schéma, honnêteté et mesures dans `docs/KVCACHE.md`.
- **Fichier `.mar` version 3** : `manifest.kv` ne stocke que l'empreinte des caches par défaut ; `--with-kv` embarque les octets (alerte au-delà de 500 Mo). Commandes `mar seal-kvcache`, `mar kvcache-info`, `mar import --kv`.
- **Adaptateurs** : `MARLlamaCpp` (slots de llama-server, capture et injection, chat avec `cache_prompt`) et `MARVLLM` (chat sans injection de cache, PagedAttention non pris en charge).
- **Signatures multiples** : `--sign-key` répétable, `--trusted-key` répétable, `--threshold k`, champ `manifest.cosigns`.
- **Révocation** (`src/revocation.ts`) : journal chaîné signé par une autorité ; `mar revoke`, `--revocations` et `--authority`. La révocation refuse l'usage, pas l'intégrité.
- **Horodatage RFC 3161** (`src/tsa.ts`) : `mar anchor-tsa`, `mar verify --tsa` et `--tsa-ca`. Requête et lecture DER écrites sans dépendance ; jetons vérifiés avec `openssl ts` sur des réponses produites localement.
- **Synchronisation locale** (`src/sync.ts`) : `mar sync a.mar b.mar -o fusion.mar`. Écrit toujours un nouveau fichier ; `--on-conflict keep | abort | ask`.
- **Auto-Intelligent** (`src/autowindow.ts`) : `--auto-window` sur `chat` et `proxy`, et en mode auto dans l'application. Niveaux de 2k à 32k ; propose, n'impose pas.
- **Proxy et MAROllama** : option `autoWindow`, `captureKVCache`, `onTurn`, `promptEvaluatedTokens`.
- **Application web** : journal des tours (`GET /api/memory/turns`), génération et téléchargement de l'audit, interrupteur auto.
- **Exemple de jeu** : `examples/game-npc.ts` (`--fake`, `--bench`) et `docs/GAME.md`.
- **Application Android** : `app-android/` (Capacitor, TypeScript sans framework), `README-android.md` et `android-overlay/`.
- `src/portable.ts` (tri déterministe, noms d'entrée POSIX, suppression tolérante à Windows) ; `.gitattributes`.

### Modifié

- `MAROllama` : champs et méthode `callEngine` protégés pour les sous-classes.
- Un `.mar` sans cache reste en version 2 et reste lisible par la 2.x. Un `.mar` de version 3 est refusé par la 2.x (« version non prise en charge »).

### Corrigé

- Portabilité Windows : listes du système de fichiers triées avant comparaison ; noms d'entrée ZIP POSIX stricts (`\`, `..`, chemins absolus refusés) ; suppression de dossiers avec nouvelles tentatives ; bases SQLite fermées en `finally` (`close()` idempotent) ; tests POSIX-only ignorés sous Windows avec leur raison.
- CI : `continue-on-error` placé sur le step `npm audit`, et non plus sur le job `audit`.
- Tests : fuzz de `file-security` sur un échantillon déterministe (suite complète : environ 20 s en local, 249 tests).
- Exemple de jeu : `--bench` sans `--depth` plantait ; corrigé.

### Limites

- Le scellement KV n'a été testé que contre un faux llama-server. Pas de vrai GGUF, pas de vrai llama-server dans cette version.
- Horodatage : aucun service TSA réel n'a été interrogé.
- Application Android : la logique est testée, l'APK n'a pas été compilé et l'application n'a pas été exécutée sur appareil. Sur Node 18 (runtime embarqué), `node:sqlite` est indisponible : le mode RAG « Léger » est donc grisé. Le mode « Sémantique » n'est pas câblé.
- Les mesures du jeu ne reproduisent pas les chiffres de la spécification initiale (80 Mo et 60 ms pour 10 000 PNJ) ; voir `docs/GAME.md`.
- La synchronisation est locale ; pas de synchronisation réseau entre appareils. La révocation ne prouve pas la date de révocation sans ancre externe.

## [2.1.0] - 2026-12-15

### Ajouté

- **`.mar` infalsifiable** : signature Ed25519 du sceau global (`--sign-key`, `mar keygen`), HMAC optionnel (`--hmac`, `MAR_HMAC_KEY`), exigence de confiance à la lecture (`--trusted-key`, `--require-signature`), fichier d'ancre `.anchor` (`mar anchor`, `--anchor`) et vérification `--anchor` / `--strict-anchor` : retour en arrière, troncature et historique différent sont détectés. `marSignDigest`, `marVerifyDigestSignature`, `marCreateAnchor`, `marParseAnchor`, `marCheckAnchor`.
- **Durcissement du conteneur** : en-têtes locaux comparés au répertoire central, octets non décrits refusés, rapport de compression borné (`maxRatio`), nombre d'entrées borné, JSON canonique exigé (clés en double refusées), sessions en double refusées. Tests : chaque bit d'un fichier signé inversé, troncature à toutes les longueurs, ajouts.
- **Glass Box** : journal des tours (`MARTurnLog`, option `turnLog` du proxy) et dossier d'audit lisible (`marBuildAudit`, `marVerifyAudit`, `mar audit`, `mar export --with-audit`) : entrée effective, sortie, statut par tour, manifeste signable, régénération déterministe.
- **Proxy Anthropic natif** (`POST /v1/messages`, option `upstreams.anthropic`, `mar proxy --anthropic`) : `system` de premier niveau, blocs typés, boucle d'outils, `cache_control` sur le préfixe stable (jamais sur la partie variable, 4 points au plus), flux SSE natif relayé sans tampon.
- **Proxy Gemini natif** (`:generateContent` / `:streamGenerateContent`, option `upstreams.gemini`, `mar proxy --gemini`) : `contents` / `systemInstruction`, flux SSE et tableau JSON, clé en en-tête ou en paramètre.
- `src/dialects.ts` : les trois dialectes (OpenAI, Anthropic, Gemini) partagent une seule mémoire et les mêmes règles.

### Modifié

- `MAROpenAIProxyOptions.upstreamUrl` devient facultatif (au moins un amont est requis). Avec `accessToken`, chaque amont configuré exige sa clé. Le jeton d'accès est accepté dans `Authorization`, `x-api-key`, `x-goog-api-key` ou `?key=`.
- `marReadFile`, `marVerifyFile` et `marImportFile` acceptent des options de confiance (`MARTrustOptions`) ; le verdict de `marVerifyFile` porte un rapport `trust`.

### Limites

- Anthropic et Gemini sont testés contre des faux amonts, pas contre les vrais services. Pas d'horodatage RFC 3161 fourni (commandes `openssl` documentées, non exécutées ici). Le modèle d'un tour d'audit est celui de la requête, non prouvé par le checkpoint.

## [2.0.0] - 2026-12-14

### Ajouté

- `MARStore` (interface) et `MARDiskStore` : store sur disque (`index.jsonl`, `checkpoints/`, `content/`, `heads.json`), lecture à la demande, caches bornés, relecture et vérification à chaque lecture, reprise après arrêt brutal, HMAC optionnel. Mesuré : 100 000 messages, RAM du store ≈ 0,4 Mo (≈ 3 Mo après lecture de tout l'historique). Mono-écrivain. `marSyncTab`, `marVerifyAll`, `npm run bench:disk`.
- `MARDocumentIngester` / `MAROllama.ingestFile` : ingestion de TXT, MD et PDF texte simple en passages scellés (hash par passage, racine de Merkle par checkpoint), idempotente.
- `MARLocalRag` : RAG par défaut sans configuration (SQLite FTS5 via `node:sqlite`, Node ≥ 22.5), indexation incrémentale du contenu scellé.
- `MAROpenAIProxy` : proxy compatible OpenAI (`/v1/chat/completions`), préfixe stable pour le cache de l'amont (option `cache_control`), `tools`/`functions`/images du tour courant transmis intacts, SSE relayé sans tampon, autres routes `/v1/*` relayées, sessions par chemin ou en-tête, protections locales (Host, CORS fermé, jeton d'accès).
- Fichier `.mar` (`marExportFile`, `marImportFile`, `marVerifyFile`, `marScanStore`, `MARMediaStore`, `marMediaMessage`) : archive ZIP binaire scellée, export d'une session ou de tout l'historique, médias inclus ou en empreintes, import sans écrasement (fusion, conflits), vérification complète.
- CLI `mar` : `chat`, `proxy`, `ingest`, `export`, `import`, `verify`.
- Application locale : onglets Mémoire (export/import `.mar`) et Proxy.
- RAG : `MAR_RAG_Interface`, curseur `windowSize` (défaut 4 000), `checkWindowSize`, `marBuildContext`.

### Modifié (changements incompatibles, d'où la version majeure)

- Fenêtre par défaut : 4 000 tokens. `MAROllama` devient générique (`MAROllama<S extends MARStore>`). `verifyContextTokens` prend des options (`allowedTabs`). `MARRagRole` accepte `'document'`, `MARRagContext.tabs` est fourni.
- `MARRegulatedStorage.save` écrit l'instantané de l'appel (correction d'une course).

### Sécurité

- Un passage de RAG ne peut plus citer un checkpoint d'une autre session du même store (liste d'onglets autorisés appliquée avant toute lecture).

## [1.2.1] - 2026-12-05

Première publication publique.

### Ajouté

- Protocole `MAR/1.1` : empreintes SHA-256, arbres de Merkle à préfixes de domaine (`leaf:`, `node:`, `empty:`), checkpoints chaînés par `parentHash`, vérification de lien et de chaîne. Spécification dans [`docs/PROTOCOL.md`](docs/PROTOCOL.md).
- Persistance atomique : fichier temporaire exclusif (droits 0600), fsync, renommage, fsync du répertoire (POSIX ; sous Windows la durabilité du renommage n'est pas garantie), copie de secours `.bak` écrite avant le fichier principal. `save()` copie son état à l'appel.
- Authentification HMAC-SHA256 optionnelle (`hmacKey`).
- `MARAgent` : un checkpoint par onglet, chaque onglet ayant sa propre chaîne. `closeTab` et `restoreTab`, rappel `onSeal` appelé avant la libération des messages. Scellement asynchrone `createMemoryCheckpointAsync` : la tête n'avance et les messages ne sont libérés qu'après le succès du rappel ; les scellements d'un onglet sont sérialisés.
- `MARLocal` : indexe les fichiers par chemin, empreinte et horodatage, sans copie du contenu. Vérifie le contenu courant contre l'empreinte indexée. Export en pointeurs `chemin → empreinte:horodatage`.
- `MARContentStore` : contenu scellé revérifié à la lecture, erreur dédiée `ContentStoreError`.
- Liaison entre sessions : `MARAgent.linkSession(tabId, parentSessionHash)` relie la genèse d'une session à la tête d'une autre, sans copie. Champ optionnel `parentSessionHash` sur les checkpoints, absent des checkpoints non liés (leurs empreintes ne changent pas). `marVerifyChain` et `MARContentStore.fullHistory` suivent la liaison ; `MARStorage` et `importState` refusent une liaison dont la tête parente manque.
- Exemple `examples/quickstart.ts`, CI sur Node.js 20 et 22.

### Sécurité et durcissement

- `MARContentStore.onSeal` : copie et gèle le checkpoint, vérifie le contenu contre la racine de Merkle, refuse un parent absent et une branche (tête courante différente du parent).
- `MARContentStore.importState` : valide `headHash` (null ou checkpoint présent et vérifié) ; l'import reste atomique, rien n'est adopté en cas d'erreur.
- `MARAgent.onSeal` : un rappel asynchrone est refusé par le scellement synchrone, sans rejet non géré ; `closeTab` et `restoreTab` refusent la perte silencieuse de messages en attente.
- `MARLocal.loadPointers` : horodatages entiers positifs (`Number.isSafeInteger`) ; les pointeurs mal formés sont refusés.
- Permissions POSIX : fichiers de stockage en 0600 ; répertoire de stockage créé en 0700.
- CI : job `npm audit --omit=dev` non bloquant (`continue-on-error`).

### Licence

- Double licence : AGPL-3.0 (`LICENSE`) et licence commerciale optionnelle (`LICENSE-COMMERCIAL.md`).

### Dépendances

- `diff` ^8.0.0, seule dépendance d'exécution.
