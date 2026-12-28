# MAR — Memory Absolute Recall

[![GitHub tag](https://img.shields.io/github/v/tag/mih-beep/mar-protocol?label=tag&color=10b981)](https://github.com/mih-beep/mar-protocol/releases)
[![npm version](https://img.shields.io/npm/v/mar-protocol?label=npm&color=10b981)](https://www.npmjs.com/package/mar-protocol)
[![CI](https://github.com/mih-beep/mar-protocol/actions/workflows/ci.yml/badge.svg)](https://github.com/mih-beep/mar-protocol/actions/workflows/ci.yml)
[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](https://www.gnu.org/licenses/agpl-3.0)

**Une mémoire vérifiable, auditable et portable pour les systèmes d'IA.** MAR garde la mémoire d'une conversation hors du modèle, la scelle par des empreintes SHA-256 et des chaînes de Merkle, et la vérifie avant que le modèle ne la lise. La mémoire complète peut être exportée dans un seul fichier `.mar`.

(English: [README.md](README.md))

## Sommaire

- [Ce qu'est MAR](#ce-quest-mar)
- [État du projet](#état-du-projet)
- [Démarrage rapide](#démarrage-rapide)
- [Fonctionnement](#fonctionnement)
- [Chaînes et agents](#chaînes-et-agents)
- [Le fichier `.mar`](#le-fichier-mar)
- [Preuves d'intégrité](#preuves-dintégrité)
- [Boîte de verre : ce que l'IA a lu](#boîte-de-verre--ce-que-lia-a-lu)
- [Le proxy](#le-proxy)
- [Applications](#applications)
- [Recherche sémantique](#recherche-sémantique-optionnelle)
- [Ligne de commande](#ligne-de-commande)
- [Langue](#langue)
- [Mesures](#mesures)
- [Ce que la fenêtre bornée permet](#ce-que-la-fenêtre-bornée-permet)
- [Exemples du SDK](#exemples-du-sdk)
- [Compatibilité : à lire avant une mise à jour](#compatibilité--à-lire-avant-une-mise-à-jour)
- [Limites assumées](#limites-assumées)
- [Documentation, contribution, licence](#documentation-contribution-licence)

## Ce qu'est MAR

Les modèles de langage ne retiennent rien. À chaque tour, ils relisent ce que l'application leur envoie, et rien ne prouve que ce texte correspond à ce qui a réellement été dit. MAR garde la mémoire *en dehors* du modèle, la scelle, et la vérifie avant que le modèle ne la voie.

On peut l'utiliser à trois niveaux, avec la même mémoire en dessous :

| Vous êtes... | Vous utilisez... | Ce que vous obtenez |
| :--- | :--- | :--- |
| un utilisateur non développeur | l'application web locale (`npm run app`) | une conversation avec un modèle local, un onglet Mémoire (export et import de fichiers `.mar`), un onglet Proxy |
| un développeur | la commande `mar` et le SDK TypeScript | `mar chat`, `mar ingest`, `mar export`, `mar import`, `mar verify`, et l'API `mar-protocol` |
| une entreprise ou un outil | le proxy compatible OpenAI, Anthropic ou Gemini | les applications existantes obtiennent une mémoire bornée et vérifiée, sans être modifiées |

## État du projet

| Partie | État |
| :--- | :--- |
| SDK et commande `mar` (`mar-protocol` 4.1.3) | La seule dépendance d'exécution du SDK est `diff`. La CI tourne sous Linux, Windows et macOS. Node.js 22.5 ou plus récent est requis. |
| Proxy (dialectes OpenAI, Anthropic et Gemini) | Testé contre des imitations au niveau du protocole. **Non validé sur les services réels.** |
| Application de bureau (Electron) | Les installeurs Linux (AppImage, deb), Windows (NSIS) et macOS (dmg) sont produits par la CI sur le tag `desktop-v0.6`. Ils ne sont pas signés et n'ont pas été testés sur tous les systèmes. |
| Application Android (Capacitor) | La version 0.7 a été installée et lancée sur un appareil réel le 18 décembre 2026 : l'application s'ouvre, le proxy démarre, et la recherche par mots-clés est active. Une vraie conversation avec un modèle, les statistiques, et un export puis un import `.mar` réels ne sont pas encore testés. |
| Recherche sémantique | Optionnelle, désactivée par défaut. Modèle local ou Ollama. Le moteur sémantique sur Android n'est pas vérifié. |
| Scellement du cache KV | Optionnel. Testé uniquement contre un faux serveur llama.cpp. |
| Extension navigateur | Expérimentale, observation seulement. Non exécutée dans un vrai navigateur. |

## Démarrage rapide

### En tant que développeur (npm)

```bash
npm install mar-protocol      # SDK + la commande `mar`
npx mar --help
```

```typescript
import { MARAgent, MARContentStore, marVerifyChain } from 'mar-protocol';

// Le magasin de contenu : le checkpoint prouve le contenu, il ne le contient pas.
const store = new MARContentStore();
const agent = new MARAgent({ onSeal: store.onSeal });

agent.addMessage('session-1', 'Mon code de test est 4242.');
const first = agent.createMemoryCheckpoint('session-1', 'premier échange');

agent.addMessage('session-1', 'Quel est mon code ?');
const head = agent.createMemoryCheckpoint('session-1', 'question');

marVerifyChain(head, store.lookup); // true
store.fullHistory('session-1');     // les messages vérifiés, dans l'ordre
```

### Depuis les sources

```bash
git clone https://github.com/mih-beep/mar-protocol && cd mar-protocol
npm install
npm test                 # la suite de tests
npm run example          # examples/quickstart.ts
npm run app              # l'application web locale sur http://127.0.0.1:8787
```

### En tant que proxy (sans modifier votre application)

```bash
export OPENAI_API_KEY=sk-...
mar proxy --port 8080 --window-size 4000      # point d'accès compatible OpenAI sur localhost:8080
mar proxy --ollama                            # idem, devant un Ollama local (sans clé)
```

## Fonctionnement

Trois rôles distincts. Les confondre est le malentendu le plus courant.

* **Le RAG est le bibliothécaire (un confort).** Il propose les passages qui semblent pertinents pour la question. MAR en fournit un lexical sans configuration (SQLite FTS5, classement plein texte : il trouve des mots, pas des synonymes). Il accepte aussi un moteur sémantique, et tout autre moteur de recherche via `MAR_RAG_Interface`. Les empreintes de MAR ne guident pas la recherche.
* **MAR est le notaire.** Chaque message est scellé dans un checkpoint chaîné par SHA-256 et un arbre de Merkle. Quoi que renvoie le bibliothécaire, MAR relit l'original scellé, le compare à sa preuve, et rejette un passage qui ne correspond pas, qui appartient à une autre session, ou qui n'a pas de référence. L'unité de vérification est le **message entier**, jamais un fragment.
* **La fenêtre est le budget.** `windowSize` (4 000 tokens par défaut, de 256 à 10 000 000) est la quantité de texte qui parvient au modèle à chaque tour. Elle règle le coût, la latence et la mémoire utilisée. L'application prévient quand elle risque de saturer votre RAM.

![Architecture : l'application, MAR, le moteur d'inférence et la mémoire .mar](docs/diagrams/fr/architecture.svg)

### Le cycle d'un tour

Chaque tour suit les mêmes cinq étapes. MAR charge la sélection vérifiée dans la fenêtre (environ 4 000 tokens). Le modèle raisonne et appelle des outils. MAR scelle le résultat dans le checkpoint suivant (empreinte, chaîne, signature). La fenêtre est libérée, et le tour suivant recharge depuis le dernier checkpoint.

![Les cinq étapes d'un tour : charger, travailler, sceller, décharger, recharger](docs/diagrams/fr/cycle.svg)

Le prompt envoyé à chaque tour est borné par `windowSize`, quelle que soit la longueur de l'historique. Vérifier une très longue chaîne coûte un parcours complet de sa profondeur, la première fois ; les tours suivants coûtent moins (voir les limites plus bas).

### Déroulement

1. **Ingestion** : `mar ingest contrat.pdf` (txt, md ou PDF texte simple) découpe le fichier en passages et scelle chacun (une empreinte par passage, une racine de Merkle par checkpoint) dans une bibliothèque.
2. **Sélection (RAG)** : pour chaque question, le bibliothécaire propose des passages, et les messages les plus récents sont conservés.
3. **Vérification (MAR)** : chaque passage est relu depuis le magasin scellé et contrôlé. Seules les bibliothèques autorisées pour la session sont interrogées.
4. **Calcul (modèle)** : seul le contexte vérifié et borné est envoyé. La réponse est scellée.

### Pourquoi borner la fenêtre

Une fenêtre bornée est un budget, pas un handicap. Envoyer moins de texte coûte moins de préremplissage, demande un cache KV plus petit, et répond plus vite. Cette partie est de l'arithmétique, et les mesures plus bas la chiffrent sur un processeur d'entrée de gamme.

Il existe aussi un argument de qualité, à prendre avec précaution. Des études sur les longs contextes (par exemple Liu et al., 2023, *Lost in the Middle*) montrent que les modèles exploitent moins bien une information placée au milieu d'un prompt très long que sur ses bords. Les longs prompts contiennent aussi davantage de texte hors sujet qui se disputent l'attention. L'effet dépend du modèle et de la tâche, et les modèles récents en souffrent moins. L'affirmation de MAR reste modeste : **si la sélection est bonne, un prompt court composé des bons messages est souvent aussi utile qu'un prompt énorme composé de tout, pour beaucoup moins de calcul.** Les tâches qui exigent réellement tout à la fois, comme résumer un livre de 300 pages en une seule passe, demandent une fenêtre plus grande. Déplacez le curseur et mesurez sur votre propre charge.

![Fenêtre active de 4 000 tokens face à une mémoire .mar de 72 000 000 tokens : le RAG sélectionne les pages utiles](docs/diagrams/fr/window-vs-archive.svg)

![Coût cumulé théorique : sans MAR il croît en N², avec MAR en N](docs/diagrams/fr/complexity.svg)

Le graphique ci-dessus est **théorique**. Il suppose environ 200 tokens ajoutés par tour, l'historique entier renvoyé à chaque tour sans MAR, et 4 000 tokens par tour avec MAR. Le coût cumulé croît en N² sans MAR et en N avec MAR ; le rapport cumulé croît donc avec N (environ N ÷ 40 avec ces hypothèses).

Le gain sur un seul tour est plafonné par la fenêtre native du modèle. Avec une fenêtre native de 128 000 tokens et une fenêtre de 4 000 tokens, le prompt d'un tour est au plus environ 32 fois plus petit. Le chiffre mesuré de 25,21× dans les mesures plus bas est le chiffre réel, pour un historique de 100 000 tokens.

MAR ne rend pas un modèle plus intelligent. Il rend ce que le modèle lit plus petit, vérifiable et moins coûteux.

### Où se situe MAR

MAR n'est ni un moteur d'inférence, ni un RAG. C'est une couche de mémoire qui se branche sur une pile existante.

| Composant | Ce qu'il fait | Comment MAR s'y intègre |
| :--- | :--- | :--- |
| Moteurs d'inférence (Ollama, vLLM, llama.cpp) | Génèrent le texte. | MAR fournit le contexte vérifié pour les alimenter. Il ne les remplace pas. |
| RAG (recherche de passages) | Trouve les passages pertinents. | MAR prouve que les passages renvoyés n'ont pas été modifiés. |
| Frameworks d'agents (LangChain, AutoGen) | Gèrent les flux de travail et les outils. | MAR peut servir d'état persistant et auditable pour chaque agent. |
| Fournisseurs cloud | Assurent le calcul lourd. | MAR peut garder l'état sur un disque local, ce qui réduit la dépendance à un fournisseur. |

L'intégration se fait dans un sens : MAR se branche sur un système existant, et non l'inverse. Il ne choisit pas ce qui est pertinent, n'exécute pas l'inférence et n'aiguille pas les requêtes.

Ce que cela permet en retour : une clinique qui garde ses dossiers sur disque local et les vérifie hors ligne ; une entreprise qui peut montrer exactement ce que son IA a reçu (tel qu'enregistré par le proxy) ; une personne dont le fichier `.mar` circule entre modèles, fournisseurs et machines. La mémoire reste locale, la vérification se fait hors ligne, et le format est défini par [docs/PROTOCOL.md](docs/PROTOCOL.md), et non par un fournisseur. Rien de cela ne certifie une conformité : MAR prouve la cohérence, pas la vérité.

## Chaînes et agents

Chaque checkpoint contient l'empreinte du précédent. Si un seul octet change, la chaîne se rompt et la restauration est refusée.

![Une chaîne de checkpoints : C2 est altéré, donc C3 et C4 sont invalides en aval](docs/diagrams/fr/proof-chain.svg)

Chaque agent, ou onglet, a sa propre chaîne. Les agents ne copient pas la mémoire des autres. Un agent qui descend d'un autre porte l'empreinte de la tête de son parent : la preuve est une empreinte, pas une copie.

![Trois agents avec leurs propres chaînes, reliés par empreinte et puisant dans une bibliothèque .mar partagée](docs/diagrams/fr/multi-agent.svg)

`linkSession` relie la genèse d'une session à la tête d'une autre. Rien n'est copié.

```typescript
import { MARAgent, MARContentStore } from 'mar-protocol';

const store = new MARContentStore();
const agent = new MARAgent({ onSeal: store.onSeal });

agent.addMessage('travail', 'Projet : le code de test est 4242.');
const head = agent.createMemoryCheckpoint('travail', 'session de travail');

agent.linkSession('suite', head.hash);
agent.addMessage('suite', 'Reprenons le projet.');
agent.createMemoryCheckpoint('suite', 'suite du travail');

store.fullHistory('suite');
// ['Projet : le code de test est 4242.', 'Reprenons le projet.']
```

* **Ce que le lien prouve :** la session de suite descend exactement de la tête de `travail`. `fullHistory` relit les deux sessions et revérifie chaque message.
* **Ce qu'il ne fait pas :** il ne donne pas de mémoire au modèle. Le modèle ne relit que ce que l'application place dans son contexte. Le lien ne fusionne pas les onglets, et tant qu'aucun checkpoint n'est scellé il ne vit qu'en mémoire vive : après un redémarrage, réenregistrez-le si rien n'a encore été scellé.

## Le fichier `.mar`

Un fichier `.mar` contient la mémoire. Vous pouvez le copier sur une clé USB, l'envoyer par e-mail, l'archiver, ou l'importer sur un autre appareil.

```bash
mar export --all --output ~/Bureau/tout.mar          # toutes les sessions du magasin
mar export --session travail --no-media              # une session, médias en empreintes seulement
mar verify ~/Bureau/tout.mar                         # contrôle d'intégrité, n'importe rien
mar import ~/Bureau/tout.mar                         # contrôle complet, puis fusion (n'écrase jamais)
```

![Anatomie d'un fichier .mar : manifeste, checkpoints, médias optionnels et sceau global](docs/diagrams/fr/mar-file.svg)

![Un fichier .mar qui passe entre modèles, fournisseurs, machines, pays et époques](docs/diagrams/fr/portability.svg)

* **Format.** Un conteneur ZIP avec `manifest.json` (version du format, date d'export, sessions avec leur tête, liste des médias avec leurs empreintes, empreinte de chaque fichier, empreinte globale), `checkpoints/<session>.jsonl` (l'arbre complet des checkpoints de chaque session) et un dossier `media/` optionnel. Un sceau global couvre chaque octet : si un octet change n'importe où, l'import est refusé.
* **Médias.** Un message peut référencer une image ou un audio par son SHA-256 (`marMediaMessage`, `MARMediaStore`). À l'export, vous choisissez d'embarquer les fichiers ou de ne garder que leurs empreintes. À l'import, chaque média est recherché par empreinte sur l'appareil, puis extrait du fichier, ou signalé comme *manquant* : l'historique sait qu'il a existé, mais il ne peut pas être affiché. Aucun adaptateur n'attache encore les médias automatiquement.
* **Historique complet.** `--all` (ou la case à cocher de l'application) parcourt toutes les sessions du magasin. Chaque session garde son arbre de checkpoints intact. La taille du fichier dépend de vos données : mesurez-la sur les vôtres.
* **L'import n'écrase jamais.** Les nouvelles sessions sont ajoutées, et une session que le fichier prolonge est prolongée. Si votre copie locale est déjà en avance, elle est conservée. Si un même identifiant de session a deux historiques différents, c'est un **conflit** : l'identifiant fait partie de chaque empreinte de checkpoint, donc une session ne peut pas être renommée. Vous gardez votre version locale, ou vous annulez l'import.
* **Ce qu'un fichier valide prouve, et ce qu'il ne prouve pas.** Seul, un fichier prouve qu'il est cohérent en interne et qu'il n'a pas été modifié depuis son écriture. Il ne prouve pas que c'est bien l'historique que vous avez réellement eu. SHA-256 est public : quelqu'un peut construire un autre fichier cohérent et recalculer toutes les empreintes. La section suivante comble cet écart avec une clé secrète et une référence externe.

## Preuves d'intégrité

Une signature, un HMAC et un ancrage externe comblent l'écart laissé par une simple chaîne d'empreintes.

```bash
mar keygen --out ma-cle                                   # ma-cle.key (privée, mode 600) + ma-cle.pub
mar export --all --sign-key ma-cle.key --anchor -o memoire.mar
mar verify memoire.mar --trusted-key ma-cle.pub --anchor memoire.anchor
mar import memoire.mar --trusted-key ma-cle.pub --anchor memoire.anchor
```

* **Signature Ed25519.** L'export signe le sceau global, qui couvre chaque fichier, la tête de chaque session, la date et le nom de l'agent. La clé publique voyage dans le fichier, mais une clé trouvée *à l'intérieur* d'un fichier ne prouve rien sur celui qui la détient. L'import ne considère un fichier comme le vôtre que si vous fournissez la clé publique que vous connaissez (`--trusted-key`). Avec une clé de confiance, un fichier non signé, un fichier signé par quelqu'un d'autre, et un fichier dont la signature a été retirée sont tous refusés. Un attaquant qui reconstruit un historique entier et cohérent ne peut toujours pas produire votre signature. Sans `--trusted-key`, `mar verify` le dit clairement : la signature prouve la cohérence, pas l'auteur. La clé privée n'est jamais écrite dans le fichier. `mar keygen` la crée en mode 600 et refuse d'écraser un fichier existant ; `--sign-key` refuse un fichier de clé lisible par d'autres utilisateurs. La variable `MAR_SIGNING_KEY` peut aussi porter la clé.
* **Signatures multiples.** `mar export --sign-key k1.key --sign-key k2.key` signe avec plusieurs clés, et `mar verify --trusted-key k1.pub --trusted-key k2.pub --threshold 2` exige deux signatures de confiance distinctes.
* **HMAC (mode régulé).** `MAR_HMAC_KEY=<32 octets ou plus> mar export --hmac ...` ajoute un HMAC-SHA256 du sceau, et `mar verify --hmac` l'exige. À utiliser quand les deux côtés partagent un secret et que vous ne voulez pas gérer des paires de clés. Un HMAC prouve que quelqu'un qui détient la clé a écrit le fichier ; il ne peut pas distinguer les deux détenteurs.
* **Ancrage externe.** `--anchor` écrit un petit fichier texte avec la tête de chaque session et le SHA-256 du `.mar`. Conservez-le là où le détenteur du fichier ne peut pas le réécrire. `mar verify --anchor` refuse alors une **restauration ancienne** (un fichier valide plus ancien qui s'arrête avant la tête ancrée), une **troncature** (une session ancrée manque), et un **historique différent** (la tête ancrée n'est pas dans la chaîne du fichier). Un fichier qui *prolonge* l'ancrage est accepté. `--strict-anchor` exige les octets exacts de l'ancrage, et `--head <session>=<empreinte>` vérifie une tête que vous avez notée à la main.
* **Horodatage.** Un ancrage prouve *quoi*, pas *quand*, tant qu'un tiers ne l'a pas horodaté. `mar anchor-tsa memoire.mar` demande un horodatage RFC 3161 (autorité par défaut `https://freetsa.org/tsr`, modifiable avec `MAR_TSA_URL`) et écrit `memoire.mar.tsr`. `mar verify memoire.mar --tsa memoire.mar.tsr` le vérifie par rapport au manifeste. Les jetons d'horodatage ont été vérifiés avec `openssl ts` contre des réponses produites localement ; aucune autorité en ligne n'a été interrogée.
* **Révocation.** `mar revoke <cle.pub> --authority-key autorite.key` ajoute une révocation signée et chaînée. Un fichier signé par une clé révoquée est refusé à l'usage. Son intégrité n'est pas touchée. Le journal ne vaut que ce que vaut l'autorité qui le signe.
* **Durcissement du conteneur.** Le lecteur refuse les chemins contenant `..` ou absolus, les entrées en double, les en-têtes locaux qui ne concordent pas avec le répertoire central, les octets qu'aucune entrée ne décrit, les ordures en début ou en fin de fichier, les taux de compression anormaux, les contenus trop gros, les JSON non canoniques, et les sessions en double. Les tests de sécurité modifient un échantillon déterministe de décalages d'octets et de points de troncature. Des boucles exhaustives de corruption octet par octet couvrent le JSON du snapshot `MARStorage`, et le décodeur `.kvc` teste chaque octet de son enveloppe. Ce n'est pas un test exhaustif de chaque bit d'un fichier `.mar`.
* **Ce que cela ne donne pas.** Une signature prouve qu'une clé a signé, rien de plus. Un vieux fichier à signature valide reste valide : une restauration ancienne n'est détectée que par rapport à un ancrage ou à une tête que vous avez gardée, ou par le magasin local à l'import. La date dans le fichier (`exportedAt`) est l'horloge du signataire.

## Boîte de verre : ce que l'IA a lu

Un checkpoint scelle la question et la réponse. Il ne scelle pas le prompt système, la sélection du RAG, ni les messages récents qui ont réellement été montrés au modèle. Le proxy tient donc un **journal des tours** (`<dossier>/turns/<session>.jsonl`, chaîné par empreintes et relié au checkpoint qui scelle chaque réponse ; `--no-audit-log` le désactive). Le dossier d'audit transforme ce journal en quelque chose qu'une personne peut lire, sans analyser du JSONL ni ouvrir une archive ZIP.

![Boîte noire contre boîte de verre : la boîte de verre liste le contexte lu par l'IA, avec le nombre de tokens et une empreinte](docs/diagrams/fr/glass-box.svg)

```bash
mar export --all --with-audit --sign-key ma-cle.key --anchor -o memoire.mar  # écrit aussi memoire.audit/
mar audit memoire.mar --out memoire.audit                                    # écrit le dossier à partir du .mar et de son journal
mar audit memoire.mar --verify memoire.audit --trusted-key ma-cle.pub        # régénère et compare, octet par octet
```

```
memoire.audit/
  index.md              fichier, empreintes, sessions, modèles déclarés, résultat de vérification
  session-<id>.md       tour par tour : métadonnées, entrée réellement envoyée, sortie, contrôles
  turns/<id>.jsonl      le journal chaîné brut (copie lisible par machine)
  audit.manifest.json   empreinte de chaque fichier, du .mar et des têtes du journal ; signé si vous fournissez une clé
```

Pour chaque tour, le fichier montre l'heure, la session, le modèle, les empreintes du checkpoint parent et du checkpoint courant, l'**entrée telle qu'envoyée** (prompt système, historique stable, passages du RAG injectés, derniers messages, votre tour courant) avec son SHA-256, la **sortie** (réponse et appels d'outils), et un statut : *vérifié et intègre*, *rejeté ou altéré* avec la raison, ou *entrée non journalisée* quand seules la question et la réponse scellées existent. Les tours qui demandent un outil sont journalisés dans leur propre section, car MAR ne scelle que les réponses textuelles finales.

* **Dérivé, non cru sur parole.** Le dossier est régénéré à partir du `.mar` et du journal. `mar audit --verify` reconstruit chaque fichier et compare les octets : un fichier Markdown modifié est repéré même si quelqu'un réécrit le manifeste. Signez le manifeste et mettez son empreinte dans l'ancrage (`--with-audit --anchor` le fait) pour repérer un journal réécrit et rechaîné en bloc.
* **Ce qu'il prouve.** Les questions, les réponses et leur ordre sont exactement le contenu scellé. Pour les tours journalisés, l'entrée enregistrée correspond à son empreinte et est liée au checkpoint, la question et la réponse enregistrées sont égales à celles scellées, et chaque message de contexte se retrouve dans le contenu scellé. Les passages RAG issus de documents se retrouvent dans la bibliothèque scellée, quand la bibliothèque est dans le fichier.
* **Ce qu'il ne prouve pas.** Que ces octets sont bien ce que le modèle a reçu : c'est le registre propre du proxy, et le modèle n'est pas témoin. Quel modèle a répondu : le nom vient de la requête, et aucun checkpoint ne le lie. L'heure : l'horloge est locale. Les images sont remplacées par leur empreinte dans le registre. Sans signature ni ancrage, rien ne montre que le journal est celui qu'a écrit le proxy.

## Le proxy

Pointez n'importe quel client compatible OpenAI vers `http://localhost:8080/v1`, ou vers `http://localhost:8080/s/<nom>/v1` pour une session nommée quand le client ne peut pas définir d'en-têtes. Le même proxy parle aussi les API natives d'Anthropic et de Gemini, sur la même mémoire.

```bash
export MAR_ANTHROPIC_API_KEY=sk-ant-...  GEMINI_API_KEY=...
mar proxy --anthropic --gemini                 # OpenAI + Anthropic + Gemini sur un même port
mar proxy --anthropic --no-openai              # Anthropic seulement
```

| API | Point d'accès sur le proxy | Réglage du client |
|---|---|---|
| Compatible OpenAI | `POST /v1/chat/completions` | URL de base `http://localhost:8080/v1` |
| Anthropic | `POST /v1/messages` | URL de base `http://localhost:8080` (le SDK ajoute `/v1/messages`) |
| Gemini | `POST /v1beta/models/<modèle>:generateContent` et `:streamGenerateContent` | URL de base `http://localhost:8080` |

* **Seul `messages` est remplacé.** Le proxy réécrit l'historique des messages en contexte vérifié. `tools`, `tool_choice`, `functions`, `response_format`, `stream_options` et tous les autres champs passent sans changement. Les images et audios du tour courant passent intacts. Les autres routes `/v1/*` (modèles, embeddings, audio) sont relayées telles quelles.
* **Anthropic.** `system` reste un champ de premier niveau. `max_tokens`, `tools`, `tool_choice`, `thinking` et `metadata` passent. Une boucle d'outils est reconnue : un `tool_result` n'est pas une nouvelle question, donc le tour courant est transmis intact et seule la réponse textuelle finale est scellée. Les événements envoyés par le serveur sont relayés dès leur arrivée. Le cache de prompt place `cache_control` sur le dernier bloc du préfixe stable, jamais sur la partie variable (passages du RAG, échanges récents, votre question). Si votre propre requête porte déjà quatre points de cache, MAR n'en ajoute aucun. Désactivez-le avec `upstreams.anthropic.cacheControl: false`. Les blocs de réflexion et les réponses `refusal` ou `pause_turn` ne sont pas scellés.
* **Gemini.** `systemInstruction`, `generationConfig`, `safetySettings`, `tools` et `toolConfig` passent. `contents` est remplacé par le contexte MAR. Le streaming fonctionne avec `alt=sse` et avec le flux JSON en tableau. La clé d'API peut être envoyée dans `x-goog-api-key` ou dans `?key=`. Gemini n'a pas de `cache_control` ; son cache automatique de préfixe profite du préfixe stable, et rien n'est ajouté. Les requêtes avec `cachedContent` sont transmises sans changement.
* **Cache de préfixe en général.** OpenAI et Anthropic mettent en cache le début d'une requête. Le contexte est donc construit en deux parties : un **préfixe stable** (prompt système et historique en blocs alignés, identiques d'un tour à l'autre) et une **partie variable** (derniers échanges, passages du RAG, votre question). Le RAG ne touche jamais au préfixe.
* **Mêmes règles partout.** Un historique avec images, pièces jointes ou appels d'outils est transmis sans changement et non retenu (`x-mar-passthrough` en indique la raison). Les erreurs de l'amont sont relayées telles quelles et ne scellent rien. Un client qui se déconnecte en cours de flux ne scelle rien. Une seule mémoire sert les trois dialectes : une conversation commencée par OpenAI peut se poursuivre par Anthropic.
* **Mode clé du client** (`mar proxy --passthrough-auth`) : le proxy ne détient aucune clé de fournisseur. L'en-tête `Authorization` ou `x-api-key` du client passe sans changement et n'est jamais stocké. Incompatible avec `--ollama` et avec une clé configurée.
* **Sécurité.** Le proxy n'écoute que sur 127.0.0.1, refuse les en-têtes `Host` étrangers, exige `application/json`, et ne répond aux requêtes CORS de pré-vérification que pour les origines que vous listez. Si vous configurez une clé d'API, définissez aussi `MAR_ACCESS_TOKEN`, sinon n'importe quel programme local peut dépenser votre clé. C'est du HTTP simple, sans TLS.
* **Non validé sur les services réels.** Les trois dialectes sont testés contre des imitations au niveau du protocole qui reproduisent les formats documentés. Faites votre propre test d'acceptation sur les points d'accès réels avant de vous y fier.

## Applications

### Application MAR (web locale)

`app/` est une application hôte qui utilise le SDK. Elle ne le modifie pas. Choisissez un modèle, discutez, fermez, rouvrez : la conversation est relue depuis la chaîne vérifiée.

```bash
ollama serve            # Ollama doit être installé et lancé
npm run app             # puis ouvrez http://127.0.0.1:8787
```

* Discussion par l'adaptateur Ollama, avec un checkpoint scellé par échange. Les sessions sont enregistrées dans `data/app/sessions.json` et revérifiées au démarrage : un fichier altéré refuse de se charger.
* Une liste de sessions. Chaque conversation rouverte est reconstruite depuis la chaîne vérifiée, avec un badge « vérifiée » ou « chaîne invalide ».
* Import de fichiers `.gguf` quantifiés. Le fichier est écrit sur disque au fil du flux, sa signature GGUF est contrôlée, son SHA-256 est calculé à la volée et comparé à une empreinte attendue si vous en donnez une, puis il est enregistré dans Ollama.
* Mode régulé facultatif : définissez `MAR_HMAC_KEY` (32 octets ou plus) et le fichier d'état est authentifié.
* Limites : utilisateur unique, `127.0.0.1` seulement, sans authentification. Ne l'exposez pas sur un réseau. Chaque sauvegarde réécrit tout le fichier d'état, donc les très longs historiques sont plus lents à enregistrer. La sélection de contexte est « les messages les plus récents dans le budget » ; la recherche sémantique est un point d'extension, non fourni dans cette application. Ollama s'installe à part. llama.cpp n'est pas embarqué.

`app/` ne fait pas partie du paquet npm publié. Il est fourni dans le dépôt.

### Application de bureau

`app-desktop/` lance la même interface que `npm run app` dans une fenêtre Electron, sous Linux, Windows et macOS. Le serveur tourne dans l'application, sur `127.0.0.1` uniquement. Les installeurs ne sont pas signés : Windows peut afficher un avertissement SmartScreen, et macOS peut bloquer l'application. Le paquet de bureau n'inclut ni le modèle sémantique, ni `@huggingface/transformers`. Pour lancer depuis les sources, voir [app-desktop/README-desktop.md](app-desktop/README-desktop.md).

### Application Android

`app-android/` est une application Capacitor avec un runtime Node embarqué. L'application fait tourner le proxy sur l'appareil lui-même (`http://127.0.0.1:8080/v1`, compatible OpenAI). Tout client sur le même appareil configuré avec une URL de base compatible OpenAI peut s'y connecter. L'APK n'intercepte rien. Intercepter les applications Claude, ChatGPT ou Gemini sur Android (VPN et autorité de certification) est prévu pour une version ultérieure.

La version de publication peut embarquer le modèle sémantique local (environ 280 Mo, estimation à confirmer dans le journal de la CI). La CI le récupère avec `app-android/scripts/fetch-model.mjs`, et avec `MAR_REQUIRE_MODEL=1` la compilation échoue si le modèle manque. Sans le modèle, l'APK reste en recherche par mots-clés. Le chargement du moteur sémantique sur un téléphone n'est pas vérifié. L'interface de l'application est uniquement en français, comme indiqué dans la section langue. Voir [app-android/README-android.md](app-android/README-android.md).

### Extension navigateur (expérimentale, observation seulement)

`extension/` est une extension Manifest V3. Elle observe la dernière question et la dernière réponse sur claude.ai, chatgpt.com et gemini.google.com une fois la réponse terminée, et scelle chaque échange dans une chaîne de hachage SHA-256 conservée dans le navigateur. Elle n'envoie rien, ne réécrit aucune requête, et ne réduit ni les tokens ni les quotas. La chaîne n'est pas signée : elle montre que le journal n'a pas été modifié, pas qui l'a écrit. Vérifiez un export hors du navigateur avec `node extension/tools/verify-journal.mjs <fichier>`. Détails et limites : [extension/README.md](extension/README.md).

### Compilations et publications

Pousser un tag déclenche une compilation. Un tag `desktop-v*` lance `.github/workflows/desktop.yml` et joint les installeurs à une pré-version. Un tag `android-v*` lance `.github/workflows/android.yml` et joint un APK de débogage, non signé pour une distribution.

```bash
git tag -a desktop-v0.1 -m "Application de bureau de test" && git push origin desktop-v0.1
```

iOS n'est pas pris en charge. Distribuer sur iOS demande un compte développeur Apple, la revue de l'App Store, et un moyen d'embarquer le runtime Node. Un portage iOS est possible, et la spécification du protocole dans [docs/PROTOCOL.md](docs/PROTOCOL.md) suffit pour écrire un client compatible.

## Recherche sémantique (optionnelle)

MAR peut retrouver des passages par le sens, et pas seulement par mots-clés. Trois options :

| Moteur | Mise en place | Remarques |
| :--- | :--- | :--- |
| Recherche par mots-clés (SQLite FTS5) | aucune | Par défaut, toujours disponible. Trouve des mots, pas des synonymes. |
| Modèle local `multilingual-e5-small` | Installez `@huggingface/transformers` dans votre projet et indiquez le dossier du modèle dans `MAR_ONNX_MODEL_DIR`. | Environ 118 Mo, ONNX, sans accès réseau. Le périphérique vaut `cpu` par défaut ; `MAR_EMBED_DEVICE` le change. |
| Ollama | `ollama pull nomic-embed-text` | Option avancée, qui utilise votre propre serveur Ollama. |

Le moteur sémantique se charge à la demande. Si le paquet manque, MAR signale `engine-unavailable`, et il ne revient jamais silencieusement à autre chose. Chaque passage retrouvé est contrôlé par rapport au message scellé avant d'être montré. Mise en place et limites : [docs/RAG.md](docs/RAG.md).

## Ligne de commande

| Commande | Ce qu'elle fait |
| :--- | :--- |
| `mar chat` | Discuter dans le terminal avec un modèle local, avec mémoire et documents. |
| `mar ingest <fichiers>` | Sceller des documents (txt, md, PDF texte simple) dans une bibliothèque. |
| `mar proxy` | Lancer le proxy compatible OpenAI, Anthropic et Gemini. |
| `mar export` / `mar import` | Écrire un fichier `.mar`, ou en fusionner un. L'import n'écrase jamais. |
| `mar verify <fichier.mar>` | Contrôler un fichier `.mar`. N'importe rien. |
| `mar keygen --out <prefixe>` | Créer une paire de clés Ed25519 : `<prefixe>.key` (privée) et `<prefixe>.pub`. |
| `mar anchor <fichier.mar>` | Écrire un ancrage externe pour un fichier `.mar`. |
| `mar anchor-tsa <fichier.mar>` | Demander un horodatage RFC 3161 pour un fichier `.mar`. |
| `mar sync <a.mar> <b.mar> -o <fusion.mar>` | Fusionner deux fichiers locaux dans un nouveau fichier. N'écrase jamais une entrée. |
| `mar revoke <cle.pub> --authority-key <fichier>` | Enregistrer une révocation signée d'une clé. |
| `mar audit <fichier.mar>` | Écrire le dossier d'audit lisible, ou le vérifier avec `--verify`. |
| `mar seal-kvcache` / `mar kvcache-info` | Sceller et inspecter un cache KV llama.cpp facultatif. |
| `mar doctor` | Contrôler le magasin local et lister les collisions de noms de session. |

Lancez `mar <commande> --help` pour les options.

## Langue

L'application MAR, et l'application de bureau qui affiche la même page, sont disponibles en **français** et en **anglais**, et dans aucune autre langue pour l'instant. Au premier lancement, la page suit la langue de votre navigateur : français si elle commence par `fr`, anglais sinon. Changez-la dans **Paramètres**, en bas de la barre latérale gauche. Le choix est conservé dans le navigateur, et la page se recharge pour l'appliquer.

* **Traduit :** chaque texte de la page, les messages qu'elle affiche, les descriptions pour les moteurs de recherche, et les erreurs que le serveur signale. Le serveur envoie un `code` stable à côté de son message français, et la page traduit ce code.
* **Pas encore traduit :** les messages issus des contrôles d'intégrité du SDK (par exemple une chaîne rompue) et les détails techniques qu'ils citent. L'interface de l'application Android est uniquement en français. Les fichiers de documentation restent dans leur langue actuelle.
* L'API conserve son champ `error` en français pour les appelants existants. Les nouveaux appelants peuvent utiliser `code` et `kind`.

## Mesures

Les chiffres ci-dessous ont été mesurés avec `npm run bench:ratios` sur un processeur grand public d'entrée de gamme (**Intel Celeron N4020 @ 1.10 GHz**), en simulant une conversation d'environ 100 000 tokens. Pour les reproduire sur votre matériel :

```bash
npm run bench:ratios -- --history-tokens 100000 --select-tokens 4000 --markdown
```

### Préremplissage et cache KV

| Métrique | Sans sélection | Avec sélection bornée et MAR | Rapport |
| :--- | :--- | :--- | :--- |
| Tokens de préremplissage par tour | 100 672 | 3 993 | **25,21× moins** |
| Cache KV (agent actif) | 12,3 Go | 499,1 Mo | — |

La réduction du préremplissage vient de la sélection bornée. L'apport de MAR est que le texte sélectionné est vérifié comme exactement celui qui a été enregistré.

### Mémoire des agents inactifs

| Métrique mesurée | Valeur |
| :--- | :--- |
| Historique gardé en RAM classique (tas JavaScript) | 427,5 Ko |
| Pointeur utilisable par `restoreTab` (agent inactif) | 104,5 octets |
| Réhydratation complète depuis le disque (lecture et vérification) | 132,65 ms, pour un fichier d'état de 600,8 Ko |

Les 104,5 octets sont la taille de l'objet JavaScript qui contient le pointeur. Ce n'est pas l'empreinte mémoire totale d'un agent suspendu.

### Coût cryptographique

| Métrique mesurée | Valeur |
| :--- | :--- |
| Débit SHA-256 (limite du processeur) | 431 Mo/s |
| Relecture vérifiée de la sélection et de sa chaîne | 5,288 ms |
| Relecture vérifiée de l'historique entier | 55,89 ms |

La relecture vérifiée de la sélection est 10,6× plus rapide que celle de l'historique entier.

Le magasin disque a été mesuré à part avec `npm run bench:disk` : sur 100 000 messages, le magasin occupe environ 0,4 Mo de RAM après une lecture vérifiée de la fin, et environ 3 Mo après une lecture de tout l'historique.

## Ce que la fenêtre bornée permet

Les mesures ci-dessus ne sont pas seulement des coûts. Elles déterminent ce qui est praticable.

* **Le coût de chaque tour est borné.** Le prompt envoyé au tour 10 000 est borné par le même `windowSize` qu'au tour 10. Sans sélection, le coût cumulé d'une conversation croît comme le carré de son nombre de tours. Avec une fenêtre bornée, il croît linéairement (théorique, voir le graphique plus haut).
* **Un agent inactif garde un petit pointeur en mémoire.** L'objet pointeur mesure 104,5 octets. L'historique de l'agent reste sur disque, et il est relu et vérifié à la reprise (132,65 ms pour un fichier d'état de 600,8 Ko, mesuré).
* **La mémoire est un fichier.** L'historique ne dépend pas du fournisseur qui hébergeait la conversation. Le fichier `.mar` reste sur disque et peut être vérifié hors ligne, sans accès réseau.

Ce sont des conséquences des mesures de cette section, pas des promesses sur un produit.

## Exemples du SDK

Des programmes courts dans `examples/` montrent l'usage du SDK. Ils tournent avec un modèle factice, car le SDK ne contient aucun moteur d'inférence.

| Exemple | Ce qu'il montre | Lancement |
| :--- | :--- | :--- |
| `quickstart.ts` | La boucle minimale de scellement et de vérification. | `npm run example` |
| `integrity.ts` | Une altération du fichier d'état est détectée au rechargement. La copie `.bak` saine est utilisée. Si les deux fichiers sont altérés, le chargement échoue. | `npx tsx examples/integrity.ts` |
| `persistent-memory.ts` | Une conversation reprend après trois redémarrages, et un onglet peut être lié à un autre. | `npx tsx examples/persistent-memory.ts` |
| `agent-relay.ts` | Ce qu'une chaîne vérifiée prouve entre deux agents, et ce qu'elle ne prouve pas sans ancrage externe. | `npx tsx examples/agent-relay.ts` |
| `verify-log.ts` | Vérifie un fichier d'état et affiche la chaîne de chaque session. Code de sortie 0, 1 ou 2. | `npx tsx examples/verify-log.ts <fichier.json>` |
| `ollama-chat.ts` | Une boucle de discussion avec un modèle local via Ollama, avec une mémoire scellée qui survit aux redémarrages. `--fake` fonctionne sans Ollama. | `npx tsx examples/ollama-chat.ts --fake "Bonjour"` |
| `regulated-demo.ts` | Le mode régulé avec clés HMAC. | `npm run example:regulated` |

### Adaptateur de référence : Ollama

`MAROllama` est un adaptateur volontairement minimal pour l'API native d'Ollama (`POST /api/chat`). Il utilise le `fetch` intégré, sans dépendance supplémentaire.

```typescript
import { MAROllama, MARContentStore, MARStorage } from 'mar-protocol';

const storage = new MARStorage('./session.json');
const store = new MARContentStore();
const saved = await storage.load();           // lève une erreur si le fichier est corrompu
if (saved) store.importState(saved);

const mar = new MAROllama({ model: 'llama3.2', store, budgetTokens: 2000 });
const turn = await mar.chat('travail', 'Mon code de test est 4242.');
await storage.save(mar.store.exportState());  // la persistance reste sous votre contrôle
console.log(turn.text, turn.promptTokens);    // tokens de prompt mesurés par Ollama
```

* L'historique est relu et revérifié avant chaque appel. Le rôle de chaque message est scellé avec lui, donc un changement de rôle est détecté.
* Le contexte envoyé au modèle est constitué des messages les plus récents qui tiennent dans le budget. Remplacez-le par votre propre sélection avec l'option `select`.
* Si l'appel à Ollama échoue, rien n'est scellé, et le tour suivant fonctionne normalement.
* Limites : le budget est une estimation (octets ÷ 4). L'adaptateur ne sauvegarde rien par lui-même. Il couvre uniquement l'API native d'Ollama, et un seul tour à la fois par onglet.

## Compatibilité : à lire avant une mise à jour

* **MAR 3.x ne lit pas les fichiers `.mar` écrits par la 4.0.** Ils portent `integrityVersion: 4`, que la 3.x ne reconnaît pas : elle les signale donc comme altérés. Mettez chaque lecteur à jour en 4.0 avant de lui envoyer un fichier 4.0. Les fichiers écrits par les 2.x et 3.x sont encore lus par la 4.0, sans migration.
* **« `.mar` vérifié » signifie que l'en-tête et l'enveloppe sont intacts à l'import.** Le bloc complet du cache KV n'est décodé que lorsqu'il est réinjecté dans un moteur (voir [docs/KVCACHE.md](docs/KVCACHE.md)).
* **Les noms de session sont en minuscules.** Une nouvelle session écrite via l'API ou le proxy avec une majuscule reçoit un `400` (`invalid_session`). C'est un changement incompatible pour ces clients. Les sessions existantes sont lues telles quelles et ne sont jamais renommées. Un nouveau nom qui ne diffère d'un nom existant que par la casse reçoit un `409` (`session_case_collision`). L'import d'un ancien `.mar` conserve ses noms de session. Seule une collision de casse avec une session déjà présente est refusée, avant toute écriture.

## Limites assumées

* **Proxy :** HTTP simple en local. Il couvre les complétions de chat OpenAI, les messages Anthropic et `generateContent` de Gemini. Il ne couvre pas l'API OpenAI *responses*, les lots Anthropic, ni le cache explicite de Gemini. Il n'a pas été validé sur les services réels, ni sur de vraies sessions Chatbox, Open WebUI ou Cursor. Certains clients hébergés appellent l'API depuis leurs propres serveurs et ne peuvent pas atteindre `localhost`.
* **Preuve, pas vérité.** Une chaîne prouve qu'un état n'a pas été altéré. L'attribution, c'est-à-dire qui a écrit le fichier, exige une signature vérifiée avec une clé que vous connaissez, la fraîcheur exige un ancrage conservé ailleurs, et la date exige un horodatage tiers. Rien de cela ne dit que les réponses du modèle sont correctes.
* **Dossier d'audit :** un registre, pas un témoin. Le nom du modèle est celui de la requête, et l'entrée est ce que le proxy déclare avoir envoyé.
* **Horodatage :** testé contre des réponses produites localement uniquement. Aucune autorité en ligne n'a été interrogée.
* **Révocation et synchronisation sont locales.** `mar sync` fusionne deux fichiers sur une même machine, et il n'y a pas de synchronisation réseau entre appareils. La révocation enregistre la date annoncée par l'autorité. Supprimer les dernières lignes du journal ne peut pas être détecté sans ancrage externe. La concession de licences est hors périmètre.
* **Lien avec le modèle :** `modelFingerprint` est informatif. Il n'entre ni dans l'empreinte ni dans la vérification : aucun checkpoint n'est donc lié cryptographiquement à un modèle.
* **Le scellement du cache KV** n'est testé que contre un faux serveur llama.cpp, pas contre un vrai serveur llama.cpp ni un vrai modèle. vLLM n'est pas pris en charge. Le bouton « Cache KV » de l'application Android et l'option proxy `kvAccel` sans effet tant qu'un moteur n'expose pas son cache.
* **La recherche par défaut est lexicale.** SQLite FTS5 (via le module `node:sqlite` intégré à Node, encore marqué expérimental) ne trouve pas les synonymes. Branchez un récupérateur sémantique via `MAR_RAG_Interface`, ou le moteur local facultatif.
* **L'ingestion PDF est minimale.** PDF textuels, non chiffrés, aux polices ordinaires. Les PDF scannés, les PDF chiffrés et certains encodages de police sont refusés avec un message clair, jamais ingérés comme des données illisibles.
* **Magasin disque :** un seul écrivain, un seul processus à la fois par dossier. La première vérification d'une très longue chaîne lit chaque checkpoint une fois (O(profondeur)) ; les tours suivants sont en O(1).
* **Durabilité :** la séquence d'écriture atomique est standard, mais la synchronisation du répertoire (fsync) n'est pas exécutée sous Windows. Le comportement en cas de coupure de courant sur des cibles réelles (comme des eMMC ou des cartes SD) n'a pas été testé.
* **La recherche sémantique sur Android** n'est pas vérifiée sur un téléphone. La recherche par mots-clés reste active.
* **Extension navigateur :** non exécutée dans un vrai navigateur. Ses sélecteurs de page ne sont pas vérifiés (`extension/adapters.js`), et le journal scellé est stocké en clair dans le profil du navigateur.
* **Les installeurs de bureau** ne sont pas signés et n'ont pas été testés sur tous les systèmes.
* **Le SDK n'exécute aucune inférence.** Il fournit l'état à préserver et la preuve de cet état. L'adaptateur Ollama appelle un moteur que vous faites tourner vous-même.

## Documentation, contribution, licence

* **Documentation :** [docs/VISION.fr.md](docs/VISION.fr.md) (la vision, en clair), [docs/INDEX.md](docs/INDEX.md), [docs/PROTOCOL.md](docs/PROTOCOL.md) (spécification du format), [docs/RAG.md](docs/RAG.md) (recherche sémantique), [docs/KVCACHE.md](docs/KVCACHE.md) (scellement du cache KV), [CHANGELOG.md](CHANGELOG.md), [ROADMAP.md](ROADMAP.md).
* **Contribution :** voir [CONTRIBUTING.md](CONTRIBUTING.md) et [CONTRIBUTORS.md](CONTRIBUTORS.md). Toute modification du cœur exige une revue dédiée. Le code de conduite est dans [.github/CODE_OF_CONDUCT.md](.github/CODE_OF_CONDUCT.md).
* **Sécurité :** voir [SECURITY.md](SECURITY.md). Signalez les vulnérabilités en privé.
* **Licence :** double licence.
  1. **AGPL-3.0** pour un usage libre. Un produit distribué qui intègre MAR doit publier son code sous AGPL-3.0.
  2. **Licence commerciale** pour une intégration dans un produit fermé, ou un service hébergé dont le code modifié n'est pas publié. Voir [LICENSE-COMMERCIAL.md](LICENSE-COMMERCIAL.md).

  Le texte complet de l'AGPL est dans [LICENSE](LICENSE), et les mentions d'attribution sont dans [NOTICE](NOTICE).
