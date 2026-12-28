# MAR — Vision

*Ce que MAR fait, et dans quel sens va la flèche.*

---

## Ce que MAR fait

MAR garde la mémoire d'une conversation **hors de la fenêtre du modèle, sur le disque**, la scelle par des empreintes, et la contrôle avant que le modèle ne la lise.

Le modèle, le RAG et le moteur d'inférence restent ce qu'ils sont. MAR change seulement l'endroit où vit la mémoire, et il prouve que ce qui atteint le modèle correspond à ce qui a été enregistré.

![Architecture : l'application, MAR, le moteur d'inférence et la mémoire .mar](diagrams/fr/architecture.svg)

---

## La flèche

![Ce que MAR fait à chaque tour](diagrams/fr/vision-flow.svg)

En une ligne :

**Question → Passages trouvés (RAG) → Contrôlés par MAR → Modèle → Réponse scellée → fichier .mar sur le disque → relu au tour suivant**

Le sens ne change pas. La mémoire part du disque, passe par un contrôle, puis entre dans la fenêtre. La réponse repart vers le disque sous la forme d'un checkpoint scellé. Le RAG peut se tromper : MAR ne lui fait pas confiance, il contrôle ce qu'il renvoie.

![Fenêtre active de 4 000 tokens face à une mémoire .mar de 72 000 000 tokens](diagrams/fr/window-vs-archive.svg)

---

## Le cycle d'un tour

Un tour suit cinq étapes : charger la sélection vérifiée, faire travailler le modèle, sceller la réponse, libérer la fenêtre, puis recharger depuis le dernier checkpoint au tour suivant.

![Les cinq étapes d'un tour : charger, travailler, sceller, décharger, recharger](diagrams/fr/cycle.svg)

Le prompt envoyé à chaque tour est borné par `windowSize`, quel que soit le nombre de tours passés. Sans sélection, le coût cumulé d'une conversation croît comme le carré de son nombre de tours. Avec une fenêtre bornée, il croît linéairement. Ce second point est théorique, comme le montre ce graphique :

![Coût cumulé théorique : sans MAR il croît en N², avec MAR en N](diagrams/fr/complexity.svg)

---

## Ce que la flèche change

| Sujet | Sans MAR (cas courant) | Avec MAR |
| :--- | :--- | :--- |
| Coût par tour | le prompt grandit avec l'historique | le prompt est borné par la fenêtre |
| Preuve | rien ne prouve ce que le modèle a lu | chaque message est scellé ; le journal du proxy garde ce qui a été envoyé |
| Où vit la mémoire | souvent chez le fournisseur qui héberge la conversation | sur le disque, dans un fichier `.mar` |
| Plusieurs agents | chaque agent recopie le contexte | chaque agent a sa chaîne, liée par empreinte |
| Changer de fournisseur | la mémoire part avec le service | la mémoire reste dans le fichier, dont le format est documenté |
| Audit | difficile à reconstituer après coup | un dossier lisible, vérifiable hors ligne |

Chiffres et méthode : voir le [README](../README.fr.md#mesures).

---

## Ce que la flèche rend possible

Ce sont des conséquences de la forme de la flèche, pas des produits annoncés.

### Une conversation longue

Le coût par tour reste borné : le tour 10 000 est borné par la même fenêtre que le tour 10. Sur une tâche qui dure une semaine, le coût croît avec le nombre de tours, et non avec son carré.

### Une mémoire qui survit à son hébergeur

La mémoire reste sur le disque. Le fichier `.mar` se copie, s'archive, se transporte sur une autre machine et se vérifie hors ligne. Son format est documenté dans [PROTOCOL.md](PROTOCOL.md) : il ne dépend pas d'un fournisseur.

![Anatomie du fichier .mar : manifeste, checkpoints, médias optionnels et sceau global](diagrams/fr/mar-file.svg)

![Un fichier .mar qui passe entre modèles, fournisseurs, machines, pays et époques](diagrams/fr/portability.svg)

### Une chaîne par agent

Chaque agent a sa propre chaîne. Un agent qui descend d'un autre porte l'empreinte de la tête de son parent : la preuve est une empreinte, pas une copie. Des agents peuvent puiser dans une bibliothèque commune sans la dupliquer.

![Trois agents avec leurs propres chaînes, reliés par empreinte](diagrams/fr/multi-agent.svg)

![Une chaîne de checkpoints : un checkpoint altéré casse la chaîne en aval](diagrams/fr/proof-chain.svg)

### Un audit lisible

Chaque tour est scellé. Le journal enregistre ce qui a été envoyé au modèle, tel que le proxy l'a enregistré. Le dossier d'audit transforme ce journal en fichiers qu'une personne peut lire et vérifier hors ligne.

![Boîte noire contre boîte de verre : ce que l'IA a lu](diagrams/fr/glass-box.svg)

### Un monde qui se souvient (hypothèse)

Un *living memory game* serait un monde dont les personnages se souviennent de ce qui s'est passé des mois plus tôt. La flèche rend ce type de monde praticable à coût borné : un personnage inactif ne garde en mémoire qu'un petit pointeur, pendant que son historique reste sur le disque ; un personnage actif ne charge que ce dont il a besoin.

Rien de cela n'est construit aujourd'hui. C'est une conséquence des mesures, pas une feuille de route.

---

## Ce que la flèche ne fait pas

- MAR prouve la cohérence, pas la vérité : il montre qu'un état n'a pas été altéré, pas que la réponse du modèle est juste.
- Il ne rend pas le modèle plus intelligent ni plus exact.
- Il ne remplace ni le RAG, ni le moteur d'inférence, ni les outils.
- Il n'authentifie pas par défaut. La confiance demande une signature vérifiée avec une clé connue, une ancre conservée ailleurs, et un horodatage tiers.
- Il ne synchronise pas entre appareils par lui-même.
- Il ne voit pas à l'intérieur du modèle. Le journal est celui du proxy, pas un témoin.

---

## Les diagrammes

- [La flèche](diagrams/fr/vision-flow.svg) : ce que MAR fait à chaque tour
- [Architecture](diagrams/fr/architecture.svg) : l'application, MAR, le moteur, la mémoire
- [Le cycle d'un tour](diagrams/fr/cycle.svg) : charger, travailler, sceller, décharger, recharger
- [Fenêtre contre archive](diagrams/fr/window-vs-archive.svg) : 4 000 tokens face à 72 000 000
- [Complexité](diagrams/fr/complexity.svg) : N² sans MAR, N avec lui (théorique)
- [Le fichier .mar](diagrams/fr/mar-file.svg) : manifeste, checkpoints, médias, sceau global
- [Portabilité](diagrams/fr/portability.svg) : un fichier entre modèles, fournisseurs, machines, pays
- [Chaîne de preuve](diagrams/fr/proof-chain.svg) : un checkpoint altéré casse la chaîne en aval
- [Multi-agents](diagrams/fr/multi-agent.svg) : trois chaînes, liées par empreinte
- [Boîte de verre](diagrams/fr/glass-box.svg) : ce que l'IA a lu, avec le nombre de tokens et une empreinte

---

Pour aller plus loin : [README](../README.fr.md) (statut, démarrage, limites), [RAG](RAG.md) (recherche sémantique), [PROTOCOL](PROTOCOL.md) (format).

*MAR est une brique. Il ne remplace rien : il donne à la pile existante une mémoire dont l'état peut être prouvé, et restauré tel qu'il a été scellé.*
