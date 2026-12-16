# Spécification de MAR/1.1 (noyau)

Cette page décrit ce que le noyau (`src/mar-core.ts`) calcule et vérifie. Elle ne décrit pas le stockage (voir `src/mar-storage.ts`) ni les adaptateurs.

## 1. Empreinte

`marHash(data)` = SHA-256 de la chaîne UTF-8 `data`, en hexadécimal minuscule (64 caractères). Les chaînes contenant un surrogate UTF-16 isolé sont refusées : Node les encoderait en U+FFFD, et deux contenus distincts auraient alors le même hash.

## 2. Arbre de Merkle

Entrée : une liste d'empreintes `h₁ … hₙ`.

- Liste vide : racine = `marHash("empty:")`.
- Feuille : `marHash("leaf:" + h)`. Chaque entrée doit être une empreinte valide.
- Nœud : `marHash("node:" + gauche + droite)`, les deux enfants étant des empreintes hexadécimales de 64 caractères.
- Niveau de longueur impaire : le dernier élément est promu tel quel, sans duplication. Cela évite l'attaque « duplicate-leaf ».

Les préfixes `leaf:` et `node:` séparent les domaines : une feuille ne peut pas être lue comme un nœud.

## 3. Checkpoint

Un checkpoint est le tuple :

| Champ | Type | Contrainte |
|---|---|---|
| `sessionId` | chaîne | non vide |
| `depth` | entier | ≥ 0 ; 0 si et seulement si `parentHash` est `null` |
| `parentHash` | empreinte ou `null` | `null` pour la genèse |
| `merkleRoot` | empreinte | racine des empreintes de contenu scellées |
| `summary` | chaîne | texte de navigation humaine ; **fait partie de l'identité** |
| `parentSessionHash` | empreinte, optionnelle | absente sauf sur la genèse d'une session liée ; si présente, `depth` = 0 et `parentHash` = `null` |
| `hash` | empreinte | calculée, jamais librement choisie |

Calcul du hash :

```
hash = marHash( JSON.stringify([ "MAR/1.1:checkpoint", sessionId, depth, parentHash, merkleRoot, summary ]) )
```

Le JSON garantit l'absence d'ambiguïté : `null` n'est pas la chaîne `"null"`, et les séparateurs ne peuvent pas être confondus avec le contenu.

**Liaison inter-session (optionnelle).** Si `parentSessionHash` est présent, il devient le septième élément du tableau :

```
hash = marHash( JSON.stringify([ "MAR/1.1:checkpoint", sessionId, depth, parentHash, merkleRoot, summary, parentSessionHash ]) )
```

Sans ce champ, le tableau a six éléments et le hash est exactement celui ci-dessus : les checkpoints non liés gardent leur empreinte. Un tableau à six éléments et un tableau à sept ne peuvent pas produire la même chaîne.

## 4. Vérification

- `marVerifyCheckpoint(cp)` : recalcule le hash et compare. Retourne `false` pour tout tuple mal formé.
- `marVerifyLink(cp, parent)` : pour un checkpoint non lié à la genèse, même `sessionId`, `depth = parent.depth + 1` et `parentHash` égal au hash du parent. Pour une genèse liée, `parent` est la tête d'une **autre** session (`sessionId` différent) dont le hash vaut `parentSessionHash`.
- `marVerifyChain(head, lookup)` : remonte de la tête jusqu'à la genèse, en suivant aussi les liaisons inter-session. Un parent introuvable fait échouer la vérification. Un ensemble des hash déjà visités interdit les boucles. Coût : O(profondeur), c'est-à-dire proportionnel au nombre de checkpoints parcourus. Ce n'est pas un temps constant.

## 5. Ce que la preuve ne couvre pas

Un checkpoint prouve une identité, pas un contenu. Le texte scellé est confié à un content store (rappel `onSeal` de `MARAgent`, ou `MARContentStore`) qui revérifie, au moment de la lecture, l'empreinte de chaque message et la racine de Merkle du lot.

Une liaison inter-session prouve que la genèse de la session enfant désigne la tête exacte de la session parente. La racine de Merkle et le résumé de cette tête font partie de son hash, donc le contenu scellé est couvert. Elle ne prouve pas que le modèle a reçu ce contenu, ni qui a créé la liaison.

Un hash sans clé est falsifiable par quiconque peut écrire le fichier et recalculer la chaîne. L'authentification d'un fichier demande une clé HMAC (`MARStorage`, option `hmacKey`) ou une signature de la tête de chaîne, qui n'est pas incluse dans cette version.

## 6. Versions

Le préfixe `MAR/1.1` fait partie de chaque payload. Changer le format de hachage, ou la liste des champs, est une rupture de protocole : il faut alors une nouvelle version et une nouvelle valeur de préfixe.

La liaison inter-session est une extension de `MAR/1.1` sans nouveau préfixe : elle n'ajoute rien aux checkpoints non liés. Un vérificateur qui ne connaît pas cette extension rejette une genèse liée, car son hash ne correspond plus ; il ne l'accepte pas à tort.

## 7. Limites de la V1

Ce qui suit décrit le comportement réel de cette version, sans extrapolation :

- **Différentiel** : `marDiff` produit des patchs aller et retour. Le stockage des checkpoints ne les utilise pas : le content store garde les messages complets, une seule fois. Il n'y a ni compression différentielle, ni déduplication.
- **Champ `patches`** : dans l'état exporté (`MARStorage`, `MARContentStore.exportState`), le champ `patches` associe chaque hash de checkpoint à son lot de messages complets. Ce n'est pas un différentiel. Le nom est conservé pour la compatibilité du format disque ; il sera renommé en `messages` dans la v1.3, avec une note de migration.
- **Vérification** : `marVerifyCheckpoint` vérifie un checkpoint (un hash). `marVerifyChain` vérifie toute la chaîne, en O(profondeur) : le coût croît avec le nombre de checkpoints parcourus. Ce n'est pas une vérification en temps constant.
- **Modèle** : `modelFingerprint` (option de `MARAgent`) est informatif. Il n'entre ni dans le hash d'un checkpoint ni dans sa vérification : un checkpoint n'est pas lié cryptographiquement à un modèle.
- **Authenticité** : sans `hmacKey`, un fichier peut être réécrit et recalculé. Avec `hmacKey`, l'authenticité repose sur la clé.
- **Durabilité** : le fsync du répertoire est exécuté sur POSIX. Sous Windows il ne l'est pas, et la durabilité du renommage n'est pas garantie.

## 8. Extensions de format (2.x et 3.0)

Le préfixe `MAR/1.1` et le format des checkpoints ne changent pas. Les extensions ci-dessous s'ajoutent autour du noyau.

### 8.1 Fichier `.mar` : versions 2 et 3

- Un `.mar` sans cache KV reste en **version 2** (`MAR_FILE_VERSION = 2`).
- Un `.mar` qui référence des caches KV passe en **version 3** : `manifest.kv` liste les caches, et `kvcache/<sha256>.kvc` existe seulement si le cache est embarqué (opt-in). Un lecteur 2.x refuse un fichier de version 3 ; un lecteur 3.0 refuse un `manifest.kv` dans un fichier de version 2.
- L'empreinte globale (`globalHash`) n'inclut le champ `kv` que s'il est présent : un `.mar` sans cache a la même empreinte qu'en 2.x.
- Toute entrée non déclarée dans `manifest.files`, et tout fichier `kvcache/*` non référencé, sont refusés.

### 8.2 Signatures multiples et seuil

- `manifest.seal` porte la première signature Ed25519 du `globalHash`, domaine `file-seal`. `manifest.cosigns` porte les suivantes, une par clé distincte. Une clé ne signe qu'une fois.
- À la vérification, `threshold` (défaut 1) fixe le nombre minimal de signatures de clés de confiance distinctes. Une signature d'une clé révoquée ne compte pas.
- Une signature valide ne prouve pas l'innocuité du contenu : elle prouve seulement qu'une clé déterminée a scellé cet état.

### 8.3 Révocation

- Le journal de révocations est une suite de lignes JSONL. Chaque ligne contient `prev` (empreinte de la ligne précédente), `recordHash` et une signature de l'**autorité** (domaine `revocation`).
- Une révocation **refuse l'usage** d'une clé. Elle ne modifie pas l'intégrité du fichier.
- Limites : la date `revokedAt` est celle que déclare l'autorité. Retirer les dernières lignes du journal ne peut pas être détecté sans une ancre externe.

### 8.4 Horodatage RFC 3161

- L'empreinte horodatée est le SHA-256 du `manifest.json` canonique, envoyée dans une requête `TimeStampReq` avec un nonce. La requête et la réponse sont écrites en DER par le SDK, sans dépendance externe.
- Le jeton (`<fichier>.mar.tsr`) est vérifié : signature CMS, `messageDigest`, empreinte, nonce. `--tsa-ca` impose une autorité de certification ; la chaîne n'est vérifiée que sur un niveau.
- Les jetons ont été validés avec `openssl ts` sur des réponses produites localement. Aucun service TSA réel n'a été interrogé.

### 8.5 Fusion locale (`mar sync`)

- Deux `.mar` locaux donnent un **nouveau** fichier. Aucun fichier source n'est écrasé.
- Statuts par session : `only-first`, `only-second`, `identical`, `first-ahead`, `second-ahead`, `conflict`. En cas de conflit, la règle est explicite (`--on-conflict keep | abort | ask`) ; aucune fusion automatique n'est faite.
- La fusion ne transporte ni les caches KV ni les signatures d'origine : le fichier produit doit être scellé de nouveau.
