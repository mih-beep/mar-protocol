# Contribuer au Protocole MAR (SCEAU Labs)

Bienvenue dans l'écosystème ouvert **MAR (Memory Absolute Recall)**.
Ce guide définit les règles pour créer de nouveaux adaptateurs (`MAR-Med`, `MAR-Legal`, `MAR-Science`, etc.).

## 1. Règle d'Or : Immutabilité du Noyau (`src/mar-core.ts`)
- Le noyau est **verrouillé** et reste minuscule. Aucune PR modifiant les 4 invariants (`marHash`, `marDiff`, `marMerkleRoot`, `marCreateCheckpoint`) n'est acceptée dans un adaptateur. Toute évolution du noyau passe par une PR dédiée, avec revue de sécurité et vecteurs de test.
- Le noyau n'a aucun I/O et une seule dépendance (`diff`). Aucune nouvelle dépendance.
- Un adaptateur ne doit **jamais** importer de SDK propriétaire, de base vectorielle lourde ou de modèle IA. Il sert uniquement de traducteur entre un domaine réel et les invariants du noyau.

## 2. Les 6 critères d'un adaptateur conforme
1. **Vérification avant lecture :** appeler `marVerifyCheckpoint()` / `marVerifyChain()` ou comparer le hash SHA-256 avant de consommer le moindre token d'inférence.
2. **Séparation Dual Checkpoint :** distinguer `hash` / `merkleRoot` (preuve machine) et `summary` (navigation humaine). Le `summary` fait partie de l'identité du checkpoint : ne jamais le réécrire après coup.
3. **Zéro duplication :** chaque message n'est stocké qu'une fois, jamais de copies répétées. Le stockage total d'un historique de N éléments doit être O(N), pas O(N²). Le différentiel (`marDiff`) produit des patchs ; il ne sert pas à stocker les checkpoints dans cette version (voir `docs/PROTOCOL.md`, section 7).
4. **RAM bornée au repos :** l'état d'un agent inactif réside sur disque ; en mémoire, un seul checkpoint par entité inactive. Fournir une API d'éviction (`close`/`evict`).
5. **Durabilité honnête :** ne jamais annoncer qu'une donnée est persistée sans écriture réelle (fsync). Un échec d'écriture ne doit modifier aucun état en mémoire.
6. **Preuve ≠ contenu :** un checkpoint prouve l'identité d'un état, il ne le contient pas. Tout adaptateur qui libère du contenu doit le remettre à un content store (rappel `onSeal` ou équivalent) avant de le libérer.

## 3. Structure d'un Nouvel Adaptateur
- `src/adapters/mar-<domaine>.ts`, avec des imports relatifs en `.js` (ESM) vers `../mar-core.js`.
- Test unitaire dans `tests/mar-<domaine>.test.ts` (`npm test`), couvrant au minimum : corruption détectée, entrée invalide refusée, comportement en cas d'échec d'écriture.

## 4. Licence
Le projet est publié sous **AGPL-3.0** (voir `LICENSE`), avec une licence commerciale optionnelle (voir `LICENSE-COMMERCIAL.md`). En soumettant une contribution, vous acceptez qu'elle soit distribuée sous AGPL-3.0 et que le titulaire des droits puisse aussi la distribuer sous licence commerciale.
