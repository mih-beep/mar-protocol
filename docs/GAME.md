# Jeu : des PNJ à mémoire vérifiable (exemple MAR 3.0)

`examples/game-npc.ts` montre comment donner à chaque personnage non joueur (PNJ) sa propre mémoire scellée, dormante quand il n'est pas en scène, et réveillée avec sa chaîne vérifiée. C'est un **exemple**, pas un moteur de jeu.

## Pourquoi le monde vous appartient

- La mémoire de chaque PNJ est un fichier ou une chaîne de checkpoints SHA-256 que **le joueur** possède. Rien n'est envoyé à un serveur central.
- Une sauvegarde est un `.mar` : elle peut être signée, ancrée, vérifiée et fusionnée (`mar sync`) sans réseau.
- Si un PNJ a été modifié hors du jeu, le réveil le détecte : la chaîne ne se vérifie plus.

## Ce que fait l'exemple

- `World` : `talk` ajoute un échange à la mémoire du PNJ ; `sleep` ferme son onglet en conservant la tête de chaîne ; `wake` restaure l'état depuis le store, après vérification de la chaîne.
- `FakeSceneEngine` : moteur factice (il n'infère rien). Il sert à exercer le chemin complet sans modèle.
- `--fake` : démonstration (intégrité, injection d'une scène via KV factice, modèle différent ignoré).
- `--bench N [--depth d]` : mesure de mémoire et de temps de réveil.

Ce que l'exemple **ne fait pas** : il ne simule pas le monde, ne gère pas plusieurs écrivains simultanés, ne place pas de PNJ dans l'espace, et n'utilise pas de vrai modèle.

## Mesures

Commande : `node --expose-gc --import tsx examples/game-npc.ts --bench 10000 [--depth 20]`, store en RAM (cas le plus défavorable : le contenu scellé reste en mémoire). Mesures effectuées sur cette version :

| Profondeur (échanges par PNJ) | PNJ actifs | Mémoire actifs | Par PNJ | Mémoire dormants | Réveil (moyenne) |
|---|---|---|---|---|---|
| 1 | 10 000 | 8,7 Mo | 912 o | 7,5 Mo (785 o) | 0,006 ms |
| 20 | 10 000 | 108,8 Mo | 11,4 Ko | 107,6 Mo (11,3 Ko) | 0,122 ms |

**Ces chiffres ne reproduisent pas ceux de la spécification initiale (80 Mo pour 10 000 PNJ, environ 60 ms de réveil).** Ils dépendent de la profondeur de la mémoire, de la taille des messages de test et du store. Aucun des deux nombres initiaux n'a été obtenu ici.

Points à retenir :

- Le coût mémoire est linéaire en nombre d'échanges. Avec un store sur disque (`MARDiskStore`), le contenu scellé est lu à la demande, avec des caches bornés : la mesure ci-dessus, faite en RAM, est le cas le plus défavorable.
- Le réveil est linéaire en longueur de chaîne (environ 6 µs par checkpoint dans cette mesure), car la chaîne est vérifiée à chaque réveil.
- Une profondeur 200 n'a pas pu être mesurée dans des délais raisonnables : `talk` relit l'historique complet, donc le coût cumulé croît plus vite que linéairement.

## Limites

- Les mesures sont celles du store en RAM et de messages de test courts. Elles ne sont pas une référence de performance pour un jeu réel.
- Les PNJ sont indépendants : aucun partage de mémoire entre eux, aucune cohérence entre leurs souvenirs.
- Pas de vrai moteur d'inférence ici : les réponses sont factices, la qualité du jeu n'est pas évaluée.
- Un réveil est vérifié, mais la vérification ne dit pas que la conversation était bien jouée.
