# Feuille de route

Ce document dit ce qui est figé, ce qui vient ensuite, et ce qui n'est pas encore vérifié. Il ne donne pas de dates. Les versions publiées sont listées dans [CHANGELOG.md](CHANGELOG.md).

## Figé et stable (v4.1.x)

- Format `.mar` v4 : empreinte globale, export et import sans écrasement.
- Protocole MAR/1.1 : empreintes, checkpoints, chaînes ([docs/PROTOCOL.md](docs/PROTOCOL.md)).
- Clés Ed25519, HMAC et ancrage.
- Index vectoriel JSONL.
- Modes RAG.
- Glass Box : dossier d'audit vérifiable.
- API du SDK.

## Proxy MAR (v5.0), priorité au bureau

La plupart des utilisateurs travaillent sur ordinateur. Le bureau passe donc avant Android.

**Priorité haute : la sémantique dans l'app desktop.** Embarquer le modèle ONNX et `@huggingface/transformers` dans le paquet desktop (`extraResources` d'electron-builder). C'est le chemin le plus court pour que la recherche sémantique fonctionne sans installation manuelle. Aujourd'hui, le paquet de bureau ne fournit ni le modèle ni transformers : voir [docs/RAG.md](docs/RAG.md).

1. **Poids de l'APK avec modèle ONNX** : environ 280 Mo aujourd'hui, cible environ 150 Mo. Le gain profite à tous les utilisateurs.
2. **i18n étendu** (espagnol, allemand, chinois) : dictionnaires seulement, sans refonte.
3. **Cache KV dans tous les adaptateurs.** Ce ne sera pas le cas pour vLLM ni pour Ollama, qui n'exposent pas leur cache. C'est documenté dans [docs/KVCACHE.md](docs/KVCACHE.md).
4. **Synchronisation chiffrée entre appareils** : optionnelle, priorité basse.
5. **Plus tard** : onnxruntime-web (WASM) sur Android, pour débloquer la recherche sémantique sur téléphone. Publication sur Google Play en `.aab` (limite de 200 Mo), découpage par architecture (ABI).

## Hors périmètre assumé

- iOS : le portage est techniquement possible avec le plugin Node, mais il est laissé à la communauté.
- Fine-tuning local.
- Gros modèles embarqués.

## Ce qui ne changera pas

- La philosophie notariale : MAR prouve qu'un état n'a pas été modifié. Il ne prouve pas que cet état est vrai.
- Le `.mar` ne stocke pas les tenseurs lourds : les caches et les modèles sont adressés par leur empreinte.
- Double licence : AGPL-3.0 ([LICENSE](LICENSE)) et licence commerciale ([LICENSE-COMMERCIAL.md](LICENSE-COMMERCIAL.md)).

## Non vérifié à ce jour

Les tests passent, mais ce qui suit n'a pas été vérifié sur un vrai appareil ou un vrai service :

- la recherche sémantique sur Android (moteur natif, téléphone) ;
- le chargement du moteur ONNX sur le paquet de bureau installé ;
- le cache KV contre un vrai serveur llama.cpp ;
- le proxy contre les vrais services d'API et contre les clients réels ;
- l'extension navigateur dans un vrai navigateur.
