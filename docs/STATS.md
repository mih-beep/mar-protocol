# Statistiques « En chiffres »

Ce document décrit ce que MAR compte, comment il le compte, et ce qu'il ne compte pas. Les règles sont vérifiées par `tests/stats.test.ts` et `tests/app-ux.test.ts`.

## Ce qui est enregistré

Une ligne JSON par tour, dans `<dossier de données>/stats/stats-AAAA-MM.jsonl` (un fichier par mois, en 0600). Les lignes ne sont jamais modifiées : un retour 👍/👎 est une ligne de plus, et le plus récent l'emporte. Une ligne corrompue est ignorée et comptée (`skippedLines` en mode expert), sans faire échouer la lecture.

Chaque tour contient :

| Champ | Sens |
|---|---|
| `prefill` | tokens lus réellement par le moteur (compteur renvoyé par le moteur), ou `null` |
| `decode` | tokens générés réellement par le moteur, ou `null` |
| `baseline` | tokens qu'il aurait fallu lire sans la mémoire : **estimation** chars/4 de tout l'historique |
| `saved` | `max(0, baseline − prefill)`, ou `null` si l'une des deux valeurs manque |
| `baselineMethod` | `chars4` (estimation) ; `tokenizer` est prévu, non utilisé |
| `ttftMs`, `genMs`, `totalMs` | mesures en millisecondes ; réponse non streamée : `ttftMs = totalMs`, `genMs = 0` |
| `streamed` | `false` : la réponse a été reçue en bloc |
| `verifications` | `ok` : passages du RAG vérifiés contre la mémoire scellée ; `fail` : passages rejetés |
| `incomplete` | présent (`true`) quand `prefill` ou `decode` manque |

## Règles

- **Aucune estimation déguisée en mesure.** Si le moteur ne renvoie pas ses compteurs, le tour est `incomplete`, son économie vaut `null`, et il ne compte pas dans la comparaison.
- **Les mots sont une estimation.** Un mot économisé ≈ 0,75 token (`WORDS_PER_TOKEN`). Le chiffre affiché est toujours précédé de « ≈ ».
- **La comparaison est honnête.** Les totaux « sans mémoire » et « avec mémoire » ne portent que sur les tours qui ont une base et un prefill. Le pourcentage est `économie / sans mémoire`, borné entre 0 et 1.
- **Pas de minimum visuel.** Si rien n'est économisé (conversation courte), la barre vaut 0.
- **Périodes** : aujourd'hui (minuit local), 7 jours, 30 jours, tout.

## Ce que les statistiques ne font pas

Aucune note de qualité attribuée automatiquement, aucune auto-évaluation de l'IA, aucune comparaison en euros avec un abonnement. Le seul indicateur de qualité est le vote manuel : « 87 % de retours positifs ce mois (vos votes) », et il n'existe qu'avec au moins un vote.

## Endpoints

- `GET /api/stats?range=today|week|month|all` : totaux de la période.
- `GET /api/stats/tours?range=…&limit=50` : tours récents, du plus récent au plus ancien.
- `GET /api/stats/tour/:id` : un tour, avec son retour.
- `POST /api/stats/feedback` avec `{ "tourId", "vote": "up" | "down" }` : ajoute un retour. Refusé (404) si le tour n'existe pas.

En mode débutant, les réponses ne contiennent aucun mot du vocabulaire technique (`src/ux-vocabulary.ts`). En mode expert, elles ajoutent le détail (`raw`, `baselineMethod`, champs bruts du tour).

## Tests

- `tests/stats.test.ts` : tour complet ; tour incomplet ; baseline chars/4 marquée comme estimation ; non-streamé ; agrégation (sommes exactes, comparaison honnête) ; zéro économie (barre à 0) ; retours comptés et dernier vote qui l'emporte ; fichiers 0600, dossiers 0700 et rotation mensuelle ; ligne corrompue ignorée ; périodes ; composition cohérente (`saved = max(0, baseline − prefill)`).
- `tests/app-ux.test.ts` : tour enregistré après un échange réel ; réponses débutant sans vocabulaire technique ; retour 👍 compté ; validation des retours et des périodes ; moteur sans compteurs produit un tour incomplet, sans économie.

## Non livré

Le « Glass Box » grand public (détail du contexte envoyé), le récap du matin et les jalons ne sont pas dans cette version. Le journal des tours existant (onglet Mémoire) reste l'outil de détail.
