# Politique de sécurité

## Versions prises en charge

| Version | Prise en charge |
|---|---|
| 1.2.x | Oui |

## Signaler une faille

Ne publiez pas de faille dans une issue publique.

Signalez-la en privé sur https://github.com/mih-beep/mar-protocol/security/advisories/new (ou via **Security → Report a vulnerability** du dépôt). Indiquez :

- la version (`MAR/1.1`, version du paquet) et la version de Node.js ;
- les étapes minimales pour reproduire le problème ;
- l'effet attendu : altération non détectée, contournement de la vérification, fuite de contenu, déni de service ;
- si la faille exige un accès en écriture au fichier d'état ou à la mémoire du processus.

Ce projet ne garantit pas de délai de réponse. Les failles acceptées font l'objet d'un avis de sécurité et d'une version corrective.

## Périmètre

MAR détecte les altérations. Il ne les empêche pas.

- **Détection, pas prévention.** Une restauration compare l'état à son empreinte scellée. Une altération est signalée, jamais acceptée.
- **Pas d'authentification par défaut.** Sans `hmacKey`, quiconque peut écrire le fichier d'état peut recalculer une chaîne cohérente. Activez HMAC-SHA256 dans les déploiements où le fichier peut être modifié.
- **Pas de révocation.** Un checkpoint vérifié le reste ; MAR n'expose aucun mécanisme pour le retirer.
- **Le content store est fourni par l'hôte.** Une preuve ne garantit pas la disponibilité du contenu, seulement son intégrité au moment de la lecture.
- **Processus hôte compromis.** Un attaquant qui contrôle le processus peut lire ou modifier l'état en mémoire. Ce cas est hors périmètre.

Hors périmètre de ce dépôt : le moteur d'inférence, le modèle, et les intégrations qui ne sont pas publiées ici.

## Notes pour les intégrateurs

- Vérifiez chaque checkpoint reçu avec `marVerifyChain` avant de lui faire confiance.
- Traitez le texte d'une mémoire restaurée comme une donnée non fiable : MAR garantit son intégrité, pas son innocuité. Une politique de sortie reste nécessaire.
- Un échec de `onSeal` bloque la libération des messages. Ne contournez pas ce comportement.
