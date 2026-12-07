# Changelog

Le format suit [Keep a Changelog](https://keepachangelog.com/fr/1.1.0/). Les versions suivent le [versionnement sémantique](https://semver.org/lang/fr/).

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
