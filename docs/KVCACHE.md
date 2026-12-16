# Cache KV scellé (MAR 3.0)

Le cache KV est l'état interne d'un moteur après avoir lu un texte ou un document. Le stocker permet de ne pas relire ce texte à la reprise. MAR le scelle, mais **la source brute reste la seule vérité** : le cache est optionnel, ignoré sans erreur s'il ne correspond plus, et n'est jamais nécessaire pour lire, vérifier ou importer une mémoire.

## Ce que cette fonctionnalité garantit, et ce qu'elle ne garantit pas

1. **Le SHA-256 prouve l'intégrité des octets stockés. Il ne prouve pas la reproductibilité.** Si l'on recalcule le cache à partir de la source, on n'obtient pas forcément les mêmes octets : les noyaux quantifiés et les implémentations d'attention (FlashAttention, par exemple) ne sont pas bit-à-bit déterministes d'une exécution à l'autre, ni d'une machine à l'autre. Un cache peut donc être intègre et différer d'un recalcul. MAR ne compare jamais un cache à un recalcul.
2. **vLLM et PagedAttention ne sont pas pris en charge.** Leur état de cache est organisé en blocs gérés par le moteur et n'est pas exposé sous une forme que MAR puisse sceller. `MARVLLM` assure le chat sans injection de cache. Il n'existe pas de format binaire « maison » pour ces moteurs.
3. **Seul llama.cpp est couvert**, via `MARLlamaCpp` et les slots de `llama-server` (`llama_state_seq_save_file` / `llama_state_seq_load_file`). MAR n'écrit pas le format interne de llama.cpp : il enveloppe les octets que le moteur produit.
4. **Le format binaire peut changer avec la version du moteur.** C'est pourquoi la version du moteur est comparée par égalité stricte : un cache produit par une autre version est ignoré.

## Empreinte du modèle

L'empreinte n'est **pas** « nom + quantification ». C'est :

```
modelFingerprint = SHA-256( "MAR/3:model:" + JSON canonique { weightsSha256, chatTemplateSha256, prefixSha256 } )
```

- `weightsSha256` : SHA-256 du fichier GGUF (obligatoire ; calculé en flux, sans charger le fichier en mémoire) ;
- `chatTemplateSha256` : SHA-256 du template de chat ;
- `prefixSha256` : SHA-256 du préfixe exact (le system prompt), tel qu'envoyé au moteur.

Deux GGUF de même nom et de même quantification mais de contenu différent ont donc deux empreintes différentes.

## Schéma binaire de l'enveloppe `.kvc` (« MAR-KV » version 2)

Tous les entiers sont **non signés, gros-boutistes (big-endian)**. Aucun champ n'est aligné.

| Offset | Taille | Contenu |
|---|---|---|
| 0 | 8 octets | Magie `4D 41 52 4B 56 00 00 02` (« MARKV\0\0 » + version 2) |
| 8 | 4 octets | `H` : longueur de l'en-tête, entier non signé big-endian |
| 12 | `H` octets | En-tête : JSON UTF-8 canonique (clés triées, pas d'espaces inutiles, `undefined` omis) |
| 12 + H | `N` octets | Blob : octets du moteur tels quels, ou gzip si `compression` = `gzip` |
| fin − 32 | 32 octets | SHA-256 de tout ce qui précède (magie, longueur, en-tête, blob) |

Taille totale : `8 + 4 + H + N + 32`. `N` est `blobBytes` dans l'en-tête.

Champs de l'en-tête (ordre alphabétique dans le JSON) : `blobBytes`, `blobSha256`, `compression`, `descriptor` (`chatTemplateSha256`, `prefixSha256`, `weightsSha256`), `engine`, `engineVersion`, `format` (= `"MAR-KV"`), `modelFingerprint`, `source` (`kind` = `text` ou `media`, `sha256` = SHA-256 du fichier ou du texte scellé d'origine), `tokens`, `version` (= 2).

Le lecteur refuse, dans cet ordre : magie absente ou autre version ; longueur d'en-tête hors bornes ; somme de contrôle finale fausse (comparaison à temps constant) ; en-tête non canonique ou champ invalide ; `blobSha256` ou `blobBytes` incohérents ; dépassement de la limite de décodage. Un octet modifié n'importe où dans le fichier est donc refusé : c'est testé pour chaque octet.

## Taille : mesures et politique

**Mesure de compression** (test `compression : ratio mesuré…`, `tests/kvcache.test.ts`) : sur des flottants float32 de loi normale, gzip ramène le blob à **92,6 %** de sa taille d'origine. La compression est donc faible sur des états de cache réels. C'est pourquoi **gzip n'est pas activé par défaut**.

Politique :

- **Par défaut, le `.mar` ne stocke que l'empreinte** du cache (`embedded: false` : `envelopeSha256`, `blobSha256`, taille, empreinte du modèle, source). Le fichier reste petit et ne contient pas d'état de moteur.
- **Embarquer les octets est opt-in** : `mar export --with-kv` (ou `kvEmbed: true`). Les caches sont alors écrits dans `kvcache/<sha256>.kvc`.
- **Alerte au-delà de 500 Mo** (`MAR_KV_WARN_BYTES`, seuil réglable par `kvWarnBytes`) : l'export réussit, mais un avertissement est renvoyé et affiché.
- **Limite de décodage** : 4 Gio (`MAR_KV_MAX_BYTES`, réglable par `maxBytes`). Au-delà, l'enveloppe est refusée.
- `--no-kv` supprime toute mention de caches du `.mar`.
- **Compression** : désactivée par défaut ; `--compress` (ou `compress: true`) l'active pour `seal-kvcache`.

## Invalidation

Un cache est **ignoré sans erreur** (le moteur recalcule depuis la source) si l'un de ces éléments change :

| Raison | Déclencheur |
|---|---|
| `absent` | aucun cache pour cette source |
| `corrupt` | enveloppe invalide ou altérée |
| `model` | poids du GGUF différents |
| `chat-template` | template de chat différent |
| `prefix` | system prompt différent |
| `source` | média ou texte source différent |
| `engine` | moteur ou version du moteur différents |

`marKvDecide` ne lève jamais d'exception : il renvoie `{ use: false, reason, detail }`. Un échec de `loadState` est traité comme un fallback.

**Un `.mar` contenant des caches reste importable et vérifiable** sur une machine qui n'a ni le même modèle ni les mêmes médias : seuls les caches sont ignorés. Le même `.mar` ouvert avec un autre modèle ne produit pas d'erreur.

## Effet sur le préfill

Mesure sur un **serveur factice** (faux llama-server du test `MARLlamaCpp : capture → scellement → injection → réponse`, pas un vrai moteur) :

- le prefill du média tombe à 0 ; la question du tour courant reste prefillée (quelques ms) ;
- première lecture du texte : 150 tokens évalués ; reprise avec cache : 7 tokens (la question seule).

Sur un vrai llama-server, ces chiffres dépendent du modèle et du matériel ; ils **n'ont pas été mesurés ici**.

## Usage

```bash
mar ingest contrat.md                          # la source brute doit être scellée dans la mémoire
mar seal-kvcache contrat.md --url http://127.0.0.1:8080 --slot-path /srv/llama/slots \
                 --model-path modele.gguf --system "$(cat systeme.txt)"
mar kvcache-info memoire.mar
mar export --all --with-kv --output memoire.mar   # opt-in : octets embarqués
mar import memoire.mar --kv                       # range les caches dans <dir>/kvcache
```

Côté code : `MARLlamaCpp` (`captureKVCache`, `kvStore`, `slotPath`), `MARKVStore` (magasin local `<sha256>.kvc`), `marKvCapture`, `marKvResume`, `marKvEncode`, `marKvDecode`, `marKvPeek`.

## Tests

- **Empreinte fausse → fallback** : test d'invalidation (poids, template, préfixe, source, moteur).
- **KV altéré (un bit) → refusé** : enveloppe, chaque octet.
- **`.mar` avec KV sans le média source → importable** : test « empreinte seule ».
- **Même `.mar` sur un autre modèle → aucune erreur** : cache ignoré, source relue.
- **Aller-retour avec un faux llama-server** : capture, export embarqué, import, reprise, réponse.

## Limites

- Non testé contre un vrai `llama-server`, ni contre un vrai GGUF de production.
- Le SDK ne sait pas injecter un cache dans Ollama : `MAROllama` refuse `captureKVCache`.
- L'option « KV Cache » de l'application Android et le paramètre `kvAccel` du proxy sont transmis mais n'ont **aucun effet** tant que le moteur local n'expose pas son cache.
- Un cache est lié à une version précise du moteur : il n'est pas portable d'une version à l'autre, et MAR ne le tente pas.
