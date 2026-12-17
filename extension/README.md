# MAR Observateur (extension navigateur, expérimentale)

## Ce qu'elle fait

Dans votre navigateur, elle observe la dernière question et la dernière réponse de vos conversations sur `claude.ai`, `chatgpt.com` (et `chat.openai.com`) et `gemini.google.com`, une fois la génération terminée. Chaque échange est scellé dans une chaîne de hachages SHA-256 stockée dans le stockage local de l'extension. Vous pouvez exporter le journal en JSON et le vérifier, y compris hors navigateur.

## Ce qu'elle ne fait pas

- **Elle n'envoie rien.** Aucune permission réseau, aucune requête, aucun hôte autre que les quatre sites. Des garde-fous de test échouent si le code contient un appel réseau.
- **Elle ne modifie aucune requête ni aucune réponse.** Pas de réécriture web : le fournisseur reçoit exactement ce qu'il recevait. Elle ne réduit donc ni les tokens facturés, ni les quotas, ni le coût.
- **Elle ne signe rien.** Le sceau prouve qu'un journal n'a pas été modifié après écriture, mais pas qui l'a écrit. Une fin tronquée ne se voit pas dans la chaîne : il faut conserver ailleurs le nombre d'enregistrements et le dernier hachage de l'export.
- **Elle n'intercepte pas l'application Android.** L'interception mobile (VPN et autorité de certification) est prévue pour la v3.2 au plus tôt.

## Installation (mode développeur)

1. Ouvrez `chrome://extensions` (ou `edge://extensions`) et activez le mode développeur.
2. Cliquez sur « Charger l'extension non empaquetée » et choisissez le dossier `extension/`.
3. Ouvrez l'un des quatre sites : l'extension observe. L'icône « MAR Observateur » affiche le nombre d'échanges, l'état de la chaîne, et propose l'export et le vidage.

## Vérifier un export hors navigateur

```bash
node extension/tools/verify-journal.mjs mar-observateur-AAAA-MM-JJ.json --count N --last HASH
```

`--count` et `--last` sont les valeurs que vous avez conservées au moment de l'export. Sans elles, l'outil vérifie seulement l'intégrité du contenu. Code de sortie : `0` cohérent, `1` altéré ou incohérent, `2` usage incorrect.

## Limites honnêtes

- **Non testée dans un navigateur réel**, ni contre les vrais sites. Les tests couvrent la logique du sceau, la validation, l'outil de vérification et les garde-fous statiques (`npm run test:extension`).
- **Les sélecteurs de `adapters.js` sont des hypothèses non vérifiées.** Ces sites changent souvent de structure. Si un sélecteur ne correspond plus, l'extension n'observe rien pour ce site : elle n'invente aucun échange.
- **Le journal est stocké en clair** dans le profil du navigateur (`chrome.storage.local`), sans chiffrement. Quiconque accède à ce profil peut le lire.
- **Capacité limitée** : le stockage local du navigateur est de l'ordre de 10 Mo selon le navigateur. Exportez et videz régulièrement.
- **Conditions d'utilisation** : observer ses propres conversations peut être encadré par les conditions de chaque service. Vérifiez-les avant usage.
- **Appariement prudent** : une observation n'est scellée que si le nombre de questions égale celui des réponses. Une régénération crée un nouvel enregistrement, et une page redessinée sans changement ne crée pas de doublon.

## Fichiers

- `manifest.json` : permissions minimales (`storage`) et quatre sites.
- `background.js` : seul écrivain du journal ; les écritures sont sérialisées.
- `content.js` et `adapters.js` : lecture de la page, sans modification.
- `popup.html` et `popup.js` : état, export, vérification, vidage.
- `lib/seal.mjs` : logique pure du sceau (testée sous Node).
- `tools/verify-journal.mjs` : vérification d'un export hors navigateur.
- `test/` : tests de la logique et garde-fous statiques.
