# MAR — Memory Absolute Recall

**Mémoire vérifiable pour les IA.** *Verifiable memory for AI systems.*

[![Licence](https://img.shields.io/badge/licence-AGPL%203.0%20%2F%20commerciale-blue.svg)](LICENSE)
![Node](https://img.shields.io/badge/node-%E2%89%A5%2020-3c873a)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6)
![Protocole](https://img.shields.io/badge/protocole-MAR%2F1.1-lightgrey)

---

## L'idée

Un modèle de langage ne se souvient pas de ce qu'il a dit. Il relit ce qu'on lui redonne, à chaque tour, et ce qu'on lui redonne n'est pas vérifié.

MAR donne à une IA une mémoire qui se prouve :

- chaque état (conversation, onglet d'agent, document, fait) est scellé dans un **checkpoint** chaîné à son parent ;
- un checkpoint prouve une identité, pas un contenu : le texte scellé est confié à un **content store** qui le restitue, et MAR revérifie qu'il correspond à la preuve avant de le rendre ;
- un état restauré est comparé à son empreinte, donc toute altération est détectée, accidentelle ou non ;
- un agent inactif n'occupe pas de mémoire vive : il n'est qu'un pointeur, réhydraté à la demande et vérifié avant emploi.

MAR est la couche de mémoire d'un système d'inférence à état. Le moteur qui exécute le modèle n'est pas inclus dans cette version.

## Ce que MAR garantit, et ce qu'il ne fait pas

| MAR garantit | MAR ne fait pas |
|---|---|
| Qu'un état restauré est **identique** à l'état scellé (détection de toute altération) | Il **n'agrandit pas la fenêtre d'attention** du modèle. Le rappel d'un contenu ancien passe par le content store et une réinjection ciblée |
| Un checkpoint se vérifie par **un seul hash**, sans relire le contenu scellé. Vérifier une chaîne coûte O(profondeur), pas un temps constant | Il **ne contient pas** l'état dans le hash : un hash prouve, il ne restitue pas |
| Une écriture **atomique** : fichier temporaire exclusif, fsync, renommage, fsync du répertoire (POSIX), copie de secours `.bak` écrite avant le fichier principal. Sous Windows, la durabilité du renommage n'est pas garantie | Il **n'authentifie pas** par défaut. Sans clé, quiconque peut écrire le fichier peut recalculer une chaîne cohérente. Activez `hmacKey` |
| Une RAM **bornée** par agent inactif : un seul checkpoint | Il **ne gère pas la révocation** et n'inclut pas de mécanisme de licence |

La spécification complète du format est dans [`docs/PROTOCOL.md`](docs/PROTOCOL.md).

## Les 4 invariants

Le noyau ([`src/mar-core.ts`](src/mar-core.ts)) n'a aucune entrée-sortie et une seule dépendance (`diff`).

1. **Hash** : SHA-256, une empreinte déterministe par donnée.
2. **Différentiel** : `marDiff` produit les patchs aller et retour entre deux versions, et `marApplyDiff` vérifie le résultat par hash lorsqu'on fournit l'empreinte attendue. Le stockage ne l'utilise pas : le content store garde les messages complets, une seule fois. Dans l'état exporté, le champ `patches` contient ces messages complets, pas des patchs ; ce nom est conservé pour le format disque et sera renommé en v1.3.
3. **Arbre de Merkle** : agrège des empreintes en une racine. Les préfixes `leaf:` et `node:` séparent les domaines.
4. **Checkpoint** : `hash` et `merkleRoot` pour la machine, `summary` pour l'humain. Les checkpoints forment une chaîne par `parentHash`.

## Démarrage rapide

```bash
npm install
npm test          # 52 tests
npm run example
```

```ts
import { MARAgent, MARCheckpoint, marVerifyChain } from 'mar-protocol';

// Le content store : le checkpoint prouve le contenu, il ne le contient pas.
const sealed = new Map<string, readonly string[]>();
const checkpoints = new Map<string, MARCheckpoint>();

const agent = new MARAgent({
  onSeal: (cp, messages) => {
    sealed.set(cp.hash, [...messages]);
    checkpoints.set(cp.hash, cp);
  },
});

agent.addMessage('session-1', 'Mon code de test est 4242.');
const first = agent.createMemoryCheckpoint('session-1', 'premier échange');

agent.addMessage('session-1', 'Quel est mon code ?');
const head = agent.createMemoryCheckpoint('session-1', 'question');

marVerifyChain(head, (h) => checkpoints.get(h)); // true
sealed.get(first.hash);                          // ['Mon code de test est 4242.']
```

`onSeal` est appelé avant que les messages ne soient libérés de la mémoire. Si le rappel échoue, rien n'est libéré.

Si `onSeal` écrit sur disque de façon asynchrone, utilisez `createMemoryCheckpointAsync` : la tête n'avance et les messages ne sont libérés qu'après le succès de l'écriture. Les messages ajoutés pendant l'attente sont pour le scellement suivant. Le scellement synchrone refuse un rappel qui renvoie une Promise.

## Les modules

| Module | Rôle |
|---|---|
| `src/mar-core.ts` | Les 4 invariants : empreintes, différentiels, Merkle, checkpoints, vérification de chaîne |
| `src/mar-storage.ts` | Persistance atomique (durabilité garantie sur POSIX), copie de secours, authentification HMAC optionnelle |
| `src/content-store.ts` | Le contenu scellé, revérifié à la lecture contre sa preuve |
| `src/adapters/mar-agent.ts` | Un checkpoint par onglet, scellement synchrone (`createMemoryCheckpoint`) ou asynchrone (`createMemoryCheckpointAsync`), éviction (`closeTab`), réhydratation (`restoreTab`) et liaison entre sessions (`linkSession`). Les onglets restent séparés : chacun a sa propre chaîne |
| `src/adapters/mar-local.ts` | Indexe les fichiers de l'utilisateur par chemin, empreinte et horodatage, sans copie du contenu |

## Lier des sessions

`linkSession` relie la genèse d'une session à la tête d'une autre. Rien n'est copié : la session liée garde sa propre chaîne, et son premier checkpoint porte l'empreinte de la tête parente.

```ts
import { MARAgent, MARContentStore } from 'mar-protocol';

const store = new MARContentStore();
const agent = new MARAgent({ onSeal: store.onSeal });

agent.addMessage('travail', 'Projet : le code de test est 4242.');
const head = agent.createMemoryCheckpoint('travail', 'session de travail');

agent.linkSession('suite', head.hash);
agent.addMessage('suite', 'Reprenons le projet.');
agent.createMemoryCheckpoint('suite', 'suite du travail');

store.fullHistory('suite'); // ['Projet : le code de test est 4242.', 'Reprenons le projet.']
```

Ce que la liaison fait : elle prouve que la session `suite` descend de la tête exacte de `travail`, et `fullHistory` relit l'historique des deux sessions en revérifiant chaque contenu.

Ce qu'elle ne fait pas : elle ne donne pas de mémoire au modèle. Un modèle relit seulement ce qu'on lui réinjecte. C'est à l'application de prendre les messages renvoyés par `fullHistory` et de les placer dans le contexte du modèle à chaque tour. La liaison ne fusionne pas les onglets, et elle n'est gardée en RAM qu'avant le premier checkpoint : après un redémarrage, réinscrivez-la si rien n'a encore été scellé.

## Ce qui n'est pas dans cette version

- **Le moteur d'inférence et le routage vers lui.** Le SDK ne fait pas d'inférence. Il fournit l'état à conserver et la preuve de cet état.
- **Les autres adaptateurs et l'état de travail structuré.** Ils ne sont pas inclus dans cette version.
- **Une compression différentielle et une déduplication du stockage.** Le content store garde les messages complets.
- **Un lien cryptographique entre un checkpoint et un modèle.** `modelFingerprint` est informatif : il n'entre ni dans le hash ni dans la vérification.
- **Une durabilité garantie sous Windows.** Le fsync du répertoire n'y est pas exécuté.
- **Une validation matérielle.** Une coupure électrique sur une cible réelle (eMMC, SD) n'a pas été testée. La séquence d'écriture est standard, mais elle mérite une campagne sur votre matériel.

## Sécurité

Voir [`SECURITY.md`](SECURITY.md). Signalez une faille en privé, sans l'ouvrir publiquement.

## Contribuer

Voir [`CONTRIBUTING.md`](CONTRIBUTING.md). Toute modification du noyau demande une revue dédiée.

## Licence

Double licence :

- **AGPL-3.0** : voir [`LICENSE`](LICENSE). Usage libre. Un produit distribué qui intègre MAR doit publier son code sous AGPL-3.0.
- **Licence commerciale** : pour l'intégration dans un produit fermé, ou pour un service hébergé dont le code modifié n'est pas publié. Voir [`LICENSE-COMMERCIAL.md`](LICENSE-COMMERCIAL.md).

[`NOTICE`](NOTICE) indique le titulaire des droits.
