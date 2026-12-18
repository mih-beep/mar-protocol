# MAR Desktop

L'interface MAR (la même que `npm run app`) dans une fenêtre Electron, sur Linux, Windows et macOS.
Le serveur tourne dans l'application, sur `127.0.0.1` seulement. La fenêtre ne charge que cette adresse et ne suit aucun lien vers l'extérieur. Rien ne sort de l'ordinateur.

**État :** les installeurs sont produits par `.github/workflows/desktop.yml` lors d'un tag `desktop-v*`. Le serveur est testé (test de fumée, Node 22). L'application Electron n'a pas été lancée à la livraison : le premier tag en sera le test.

## Lancer depuis les sources

Depuis la racine du dépôt, une fois : `npm ci`. Puis :

```bash
cd app-desktop
npm install
npm run build:server     # compile le serveur (app/ et src/) et copie l'interface
npm start                # ouvre la fenêtre MAR
```

`npm run smoke` démarre le serveur compilé et vérifie la page d'accueil et le refus d'un hôte étranger, sans ouvrir de fenêtre.

## Fonctionnalités

Les mêmes que `npm run app` : proxy compatible OpenAI, fenêtre de contexte, recherche (RAG), valise `.mar` (export, import, vérification), statistiques, aide.

Menu **Fichier > Ouvrir le dossier des données** ouvre le dossier de la mémoire. **Aide > À propos** affiche la version.

## Où sont les données

Dans le dossier utilisateur de l'application, sous `data/` (chemin donné par Electron : `app.getPath('userData')`). Pour un autre dossier, lancer avec la variable `MAR_APP_DATA`.

## Variables utiles

Les mêmes que pour `npm run app` : `OLLAMA_URL` (défaut `http://localhost:11434`), `MAR_WINDOW_SIZE` (défaut 4000), `MAR_PROXY_PORT` (défaut 8080), `MAR_HMAC_KEY`, `MAR_PROXY_UPSTREAM`, `MAR_UPSTREAM_API_KEY`.

## Construire les installeurs

```bash
npm run build
```

Résultat dans `app-desktop/release/` : AppImage et deb (Linux), installeur NSIS (Windows), dmg (macOS). La compilation, le test de fumée puis l'empaquetage sont enchaînés. Aucun identifiant de signature n'est lu ni requis.

Sur GitHub : créer un tag `desktop-v0.1` ; le workflow compile les trois systèmes et joint les installeurs à la release de ce tag, en pré-version.

## Limites

- **Installeurs non signés.** Windows peut afficher un avertissement SmartScreen. macOS bloque une application non signée : la procédure d'autorisation dépend de la version de macOS (réglages de confidentialité et de sécurité).
- **Un seul exemplaire.** Une seconde ouverture ramène la fenêtre existante, pour qu'un seul serveur écrive dans le dossier de données.
- **Port du proxy.** Le proxy écoute sur 8080 par défaut. Si `npm run app` tourne déjà sur le même port, il faut changer `MAR_PROXY_PORT`.
- **Moteur de langage.** Aucun modèle n'est fourni : relier un moteur local (Ollama, par exemple) ou une API compatible.
- **Electron embarque Node 24** (`node:sqlite` natif). Le build est fait par CI, pas sur la machine de développement.
- **Fichier de verrouillage absent.** `app-desktop/package-lock.json` n'est pas versionné : `npm install` n'est pas reproductible tant qu'il manque.

## Structure

```
main.js            fenêtre, menu, verrou d'instance (Electron, CommonJS)
server-host.mjs    démarre le serveur MAR sur 127.0.0.1 (partagé avec le test de fumée)
scripts/           copy-app-assets.mjs (après compilation), smoke.mjs (test de fumée)
build/icon.png     icône provisoire (carré bleu) ; à remplacer par l'icône définitive
tsconfig.json      compile app/*.ts et ce qu'ils importent (src/) vers dist-server/
```
