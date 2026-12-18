/**
 * Traductions de l'interface MAR (français et anglais, rien d'autre).
 *
 * Fichier chargé comme script classique par index.html (pas de module, pas de bundler). Il expose `MARi18n` dans la page et,
 * sous Node, `module.exports` (les tests le chargent ainsi).
 *
 * Règles :
 *  - langue : le choix mémorisé (localStorage, clé `mar-lang`) l'emporte ; sinon `navigator.language` : « fr… » → français,
 *    sinon anglais. Le choix n'est écrit qu'au moment où la personne le fait.
 *  - le serveur ne traduit rien : il renvoie un `kind` (erreur humaine) ou un `code` (message d'API), et l'interface les
 *    traduit ici. Un message sans clé connue garde son texte d'origine.
 *  - chaque clé existe en français et en anglais (tests/i18n.test.ts).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MARi18n = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const LANGS = ['fr', 'en'];
  const STORE_KEY = 'mar-lang';

  const DICT = {
    fr: {
      // --- Barre latérale ---
      'side.tagline': 'Votre mémoire de conversation, vérifiée, sur cet ordinateur',
      'side.new': 'Nouvelle conversation',
      'side.modeTitle': 'Passer du mode simple au mode détaillé',
      'side.modeBeginner': 'Mode : débutant',
      'side.modeExpert': 'Mode : expert',
      'side.models': 'Modèles',
      'side.settings': 'Réglages',
      'engine.ready': 'Moteur de réponses prêt',
      'engine.regulated': ' · mode régulé',
      'engine.down': 'Le moteur de réponses ne répond pas : vérifiez qu’il est lancé.',

      // --- Onglets et accueil ---
      'tabs.home': 'Accueil',
      'tabs.chat': 'Conversation',
      'tabs.memory': 'Mémoire',
      'tabs.proxy': 'Passerelle',
      'tabs.help': 'Aide',
      'stats.title': 'En chiffres',
      'stats.period': 'Période',
      'range.today': 'Aujourd’hui',
      'range.week': '7 derniers jours',
      'range.month': '30 derniers jours',
      'range.all': 'Tout',
      'range.labelToday': 'Aujourd’hui',
      'range.labelWeek': '7 derniers jours',
      'range.labelMonth': '30 derniers jours',
      'range.labelAll': 'Au total',
      'stats.explain': 'Comparaison : ce que l’IA aurait lu sans MAR, face à ce qu’elle a réellement lu. Les mots sont une estimation.',
      'stats.without': 'Sans mémoire',
      'stats.with': 'Avec mémoire',
      'stats.headline': '{label} : ≈ {words} mots économisés · {checks}',
      'stats.compare': 'Sans mémoire : ≈ {without} mots · avec mémoire : ≈ {withMem} mots · économie : {pct} %',
      'stats.positive': ' · {pct} % de retours positifs (vos votes)',
      'stats.incomplete': ' · {count} (le moteur n’a pas renvoyé ses compteurs)',
      'stats.detail': 'Détail : {json}',
      'home.proxyTitle': 'Passerelle',
      'home.proxyText': 'Elle relie vos applications d’IA à MAR : chaque échange passe par elle et reste gardé, vérifié.',
      'home.proxyHelp': 'Comprendre la passerelle',
      'home.memTitle': 'Mémoire',
      'home.memText': 'Votre mémoire tient dans un seul fichier que vous pouvez copier, envoyer, ou importer ailleurs. Rien n’est écrasé à l’import.',
      'home.memOpen': 'Ouvrir la mémoire',
      'home.activeTitle': 'Mémoire active',
      'home.activeText': 'Plus elle est grande, plus l’IA lit de texte d’un coup, mais la réponse peut être plus lente. MAR retrouve le reste dans votre mémoire.',
      'home.searchTitle': 'Recherche dans vos conversations',
      'home.searchText': 'Choisissez comment MAR retrouve les passages utiles. Le choix est gardé ; il ne touche ni à vos conversations ni à votre mémoire.',
      'home.toursTitle': 'Derniers échanges',
      'home.toursText': 'Donnez un pouce : il vous sert à juger les réponses, MAR ne l’interprète pas.',
      'home.none': 'Aucun échange pour l’instant.',
      'tour.unmeasured': 'économie non mesurée',
      'tour.saved': '≈ {words} mots économisés',
      'vote.up': 'Utile',
      'vote.down': 'Pas utile',
      'mem.pillNone': '○ Aucune archive',
      'mem.pillBad': '✗ Altérée : une conversation ne passe plus la vérification',
      'mem.pillOk': '✓ Vérifiée : {n}',
      'mem.words': '· {n} mots',
      'mem.buttonEco': 'Éco',
      'mem.buttonBalanced': 'Équilibré',
      'mem.buttonDeep': 'Profond',
      'mem.buttonMax': 'Max',

      // --- Mémoire active, fenêtre, conversation ---
      'win.label': 'Fenêtre',
      'win.words': 'mots',
      'win.auto': 'Choix automatique',
      'win.autoTitle': 'MAR propose la mémoire active selon la question. Si vous la réglez à la main, c’est votre choix qui compte.',
      'chat.model': 'Modèle',
      'chat.activeMemory': 'Mémoire active :',
      'chat.intro': 'Choisissez un modèle, écrivez, fermez la page, revenez : la conversation est relue depuis votre mémoire et revérifiée.',
      'chat.placeholder': 'Votre message (Entrée pour envoyer, Maj+Entrée pour une ligne)',
      'chat.send': 'Envoyer',
      'chat.noModel': 'Aucun modèle sélectionné : ouvrez « Modèles ».',
      'chat.thinking': 'Le modèle réfléchit… (le premier message peut prendre plusieurs secondes, le temps de charger le modèle)',
      'chat.saved': 'Enregistrée et vérifiée',
      'chat.notSaved': 'Réponse non enregistrée sur le disque',
      'chat.failed': 'Échec : {msg} Rien n’a été enregistré pour ce message.',
      'chat.altered': 'Cette conversation ne passe plus la vérification. Rien n’a été modifié par MAR.',
      'chat.depth': 'profondeur {n}',
      'chat.expertMeta': ' · checkpoint {depth} · {hash}… · contexte {ctx}/{total} msg · prefill {tokens} tok',
      'badge.new': 'nouvelle',
      'badge.ok': 'vérifiée',
      'badge.bad': 'altérée',
      'badge.unsaved': 'non enregistrée',
      'session.none': 'Nouvelle conversation',

      // --- Conversation : aide à la lecture ---
      'help.title': 'Comprendre la passerelle',
      'help.lead': 'En une minute, sans jargon.',
      'help.noGateway': 'Sans passerelle',
      'help.noGatewaySchema': 'Vous  -->  Application d’IA  -->  Réponse\n           (la conversation s’efface à la fermeture)',
      'help.gateway': 'Avec la passerelle',
      'help.gatewaySchema': 'Vous  -->  Passerelle MAR  -->  Application d’IA  -->  Réponse\n           |                                              |\n           +--------- garde une trace (fichier) <---------+',
      'help.checks': 'Ce que la passerelle vérifie',
      'help.checksSchema': 'Chaque message  -->  [ intact ? ]  --oui-->  envoyé au modèle\n                      |\n                      +--non-->  écarté et signalé',
      'help.does': 'Ce qu’elle fait',
      'help.does1': 'Elle filtre : elle n’envoie au modèle que ce qu’il faut.',
      'help.does2': 'Elle borne : la mémoire active fixe la quantité de texte lue d’un coup.',
      'help.does3': 'Elle vérifie : chaque souvenir retrouvé est contrôlé avant d’être utilisé.',
      'help.does4': 'Elle scelle : chaque échange est ajouté à la suite, et ne peut plus être modifié en silence.',
      'help.doesnt': 'Ce qu’elle ne fait pas',
      'help.doesnt1': 'Elle ne change pas le modèle : c’est toujours lui qui répond.',
      'help.doesnt2': 'Elle garantit que la mémoire n’a pas été altérée, pas que ce qu’elle contient est vrai.',
      'help.doesnt3': 'Elle ne vous oblige pas à changer d’application : vous gardez la vôtre.',
      'help.ticks': 'Les trois coches',
      'help.tick1': 'intact : le fichier de mémoire n’a pas été modifié.',
      'help.tick2': 'utile : les passages retrouvés ont aidé la réponse (votre avis, avec le pouce).',
      'help.tick3': 'à vous : vous gardez vos conversations, vous les exportez quand vous voulez.',
      'help.more': 'Aller plus loin : le fichier README.fr.md du dépôt décrit le format et les garanties en détail.',

      // --- Mémoire ---
      'memory.title': 'Mémoire',
      'memory.intro': 'Votre mémoire tient dans un seul fichier .mar : vous pouvez le copier, l’envoyer, l’importer sur un autre appareil. Rien n’est écrasé à l’import.',
      'memory.export': 'Exporter',
      'memory.exportAll': 'Inclure tout mon historique (toutes les conversations)',
      'memory.importTitle': 'Importer',
      'memory.dropText': 'Glissez un fichier .mar ici, ou',
      'memory.open': 'Ouvrir…',
      'memory.empty': 'Aucune archive pour l’instant. Une conversation apparaîtra ici dès son premier échange.',
      'memory.expertTitle': 'Journal détaillé (mode expert)',
      'memory.expertText': 'Pour chaque tour de la conversation ouverte : l’entrée réellement envoyée au modèle, sa réponse, l’empreinte du checkpoint et le modèle déclaré. La chaîne du journal est vérifiée à l’affichage. Elle prouve la cohérence de ces enregistrements, pas ce que le modèle a réellement traité.',
      'memory.showTurns': 'Voir les tours',
      'memory.exportAudit': 'Exporter l’audit',
      'memory.downloadAudit': 'Télécharger memoire.audit.zip',
      'memory.exportNeedSession': 'Ouvrez une conversation, ou cochez « Inclure tout mon historique ».',
      'memory.exportFound': 'J’ai trouvé {sessions} ({messages} au total). Tout inclure dans le fichier ?',
      'memory.mediaFound': 'J’ai trouvé {media}. Les inclure dans le fichier (plus lourd) ?\nOK : les inclure.  Annuler : ne garder que leur empreinte (plus léger).',
      'memory.exportSaved': '✓ Fichier enregistré : {sessions}, {messages}.',
      'memory.importChecking': 'Vérification de {file}…',
      'memory.keepLocal': 'Une conversation de ce fichier existe déjà ici avec un contenu différent.\n\nGarder ma version locale de cette conversation et importer le reste ?',
      'memory.importOk': '✓ Vérifiée · {imported} ({added}).',
      'memory.importRefused': 'import refusé',
      'common.error': 'Erreur {status}',
      'memory.importKept': ' {kept}.',
      'memory.importMissing': ' {missing}.',
      'memory.auditGenerating': 'Génération…',
      'memory.auditOk': '✓ Audit généré et revérifié : {turns}, dont {journaled} avec entrée journalisée. Dossier : {dir}',
      'memory.turnsOpenFirst': 'Ouvrez d’abord une conversation.',
      'memory.turnsOk': '✓ Journal intact : {n}',
      'memory.turnsBad': '✗ Journal altéré : {error}',
      'memory.noModel': 'modèle non déclaré',
      'memory.inputSent': 'Entrée envoyée au modèle (fenêtre {window}) :',
      'memory.answer': 'Réponse :',
      'memory.verification': 'Vérification (expert) :',
      'memory.checkpointNotSealed': 'non scellé',
      'memory.checkpointLine': 'checkpoint {cp}\nentrée {input}\nsortie {output}',

      // --- Passerelle ---
      'px.title': 'Passerelle',
      'px.intro': 'Permet d’utiliser MAR avec d’autres applications (Cursor, Chatbox, etc.). Vos échanges passent par MAR et restent gardés.',
      'px.inactive': 'Inactive',
      'px.active': 'Active',
      'px.start': 'Démarrer la passerelle',
      'px.stop': 'Arrêter la passerelle',
      'px.copy': 'Copier',
      'px.copied': 'Copié ✓',
      'px.info': 'Dans votre application, choisissez « OpenAI compatible » et collez l’adresse ci-dessus (la clé peut être quelconque).',
      'px.upstream': 'API cible : {upstream}{key} · mémoire active {window} tokens.',
      'px.keyRead': ' (clé lue dans l’environnement)',

      // --- Réglages de recherche ---
      'rag.used': 'Moteur utilisé : {engine}',
      'rag.configureAdvanced': 'Configurer un moteur avancé',
      'rag.fallback': '{from} n’est pas disponible : {to} est utilisé à la place.',
      'rag.none': 'Aucun moteur de recherche n’est disponible : seuls les derniers échanges sont envoyés.',
      'rag.classique.label': 'Classique',
      'rag.classique.help': 'Retrouve les mots exacts de vos conversations. Zéro installation, fonctionne partout.',
      'rag.classique.unavailable': 'Cette version de Node ne fournit pas la base de recherche intégrée (Node 22.5 ou plus est requis).',
      'rag.classique.expert': 'Index dans le dossier de données (rag/index.sqlite), reconstruit à partir de la mémoire scellée. Rien n’est modifié dans la mémoire.',
      'rag.intelligent.label': 'Intelligent',
      'rag.intelligent.help': 'Comprend le sens (voiture ≈ véhicule), nécessite ~120 Mo téléchargés.',
      'rag.intelligent.unavailable': 'Bientôt disponible : le téléchargement du modèle n’est pas encore branché dans cette version.',
      'rag.intelligent.expert': 'Non livré dans cette version : l’installation est optionnelle et le modèle n’a pas été testé ici.',
      'rag.jeu.label': 'Jeu vidéo',
      'rag.jeu.help': 'Pour développeurs de jeux : sélection directe par l’identifiant que fournit le moteur de jeu.',
      'rag.jeu.unavailable': 'Pour développeurs de jeux. Aucun adaptateur de jeu n’est configuré.',
      'rag.jeu.expert': 'Activé seulement si un adaptateur jeu est configuré.',
      'rag.personnalise.label': 'Personnalisé',
      'rag.personnalise.help': 'Un moteur que vous ou votre équipe branchez (Qdrant, Chroma, LlamaIndex…).',
      'rag.personnalise.unavailable': 'Aucun moteur personnalisé n’est branché pour l’instant.',
      'rag.personnalise.expert': 'Plugin chargé au démarrage depuis la variable MAR_APP_RAG.',
      'rag.expertEngine': ' · {engine}{note}',

      // --- Modèles ---
      'models.title': 'Modèles',
      'models.intro': 'Téléversez un fichier .gguf. Il est vérifié avant d’être enregistré dans Ollama. Les modèles quantifiés pèsent quelques Go : gardez la page ouverte pendant l’envoi.',
      'models.expectedLabel': 'Empreinte SHA-256 attendue (facultatif)',
      'models.expectedPlaceholder': '64 caractères hexadécimaux',
      'models.upload': 'Téléverser',
      'models.close': 'Fermer',
      'models.available': 'Disponibles',
      'models.pickFile': 'Choisissez un fichier .gguf.',
      'models.received': 'Reçu et vérifié. Enregistrement dans le moteur…',
      'models.ready': 'Modèle prêt : {model}',
      'models.keptButRefused': 'Fichier gardé, mais le moteur a refusé : {msg}',
      'models.connectionLost': 'Connexion interrompue : relancez le téléversement.',
      'models.refused': 'Refusé : {msg}',
      'models.engine': 'Moteur · {name}',
      'models.uploaded': 'Téléversé · {file} · {size} Go',
      'models.none': 'Aucun modèle pour l’instant.',
      'models.noneSelect': 'aucun modèle',
      'models.noSelection': 'Aucun modèle',

      // --- Premier lancement ---
      'onb.previous': 'Précédent',
      'onb.next': 'Suivant',
      'onb.start': 'Commencer',
      'onb.title1': 'Bienvenue dans MAR',
      'onb.text1': 'MAR garde vos conversations dans un fichier que vous contrôlez, sur cet ordinateur.',
      'onb.title2': 'Une mémoire vérifiée',
      'onb.text2': 'Chaque échange est ajouté à la suite et vérifié. Si quelqu’un modifie la mémoire en secret, MAR le voit.',
      'onb.title3': 'À vous de choisir',
      'onb.text3': 'Le mode débutant suffit pour l’essentiel. Le mode expert montre les détails. Vous changez quand vous voulez, en bas à gauche.',

      // --- Réglages (dialogue) ---
      'settings.title': 'Réglages',
      'settings.language': 'Langue',
      'settings.languageHelp': 'Le choix est gardé dans ce navigateur. La page se recharge pour l’appliquer.',
      'settings.close': 'Fermer',
      'settings.fr': 'Français',
      'settings.en': 'English',

      'check.one': 'vérification réussie',
      'check.many': 'vérifications réussies',
      'conv.one': 'conversation',
      'conv.many': 'conversations',
      'msg.one': 'message',
      'msg.many': 'messages',
      'turn.one': 'tour',
      'turn.many': 'tours',
      'media.one': 'média',
      'media.many': 'médias',
      'unmeasured.one': 'échange non mesuré',
      'unmeasured.many': 'échanges non mesurés',
      'kept.one': 'conversation locale conservée',
      'kept.many': 'conversations locales conservées',
      'added.one': 'message ajouté',
      'added.many': 'messages ajoutés',
      'missing.one': 'média manquant',
      'missing.many': 'médias manquants',
      'imported.one': 'conversation importée',
      'imported.many': 'conversations importées',
      'image.one': 'image',
      'image.many': 'images',

      // --- Messages d'erreur (kind renvoyé par le serveur) ---
      'err.port-busy': 'Le port {port} est déjà utilisé. Voulez-vous que MAR en choisisse un autre ?',
      'err.no-write-access': 'MAR ne peut pas écrire dans le dossier de mémoire{dir}. Vérifiez les droits de ce dossier.',
      'err.disk-full': 'Le disque est plein : MAR ne peut plus enregistrer. Libérez de la place, puis réessayez.',
      'err.file-altered': 'Ce fichier de mémoire a été modifié ou endommagé, MAR ne peut pas l’ouvrir. Rien n’a été changé dans votre mémoire.',
      'err.file-version': 'Ce fichier vient d’une version plus récente de MAR. Mettez MAR à jour pour l’ouvrir.',
      'err.key-missing': 'Cette mémoire est protégée par une clé. Ajoutez votre clé pour continuer.',
      'err.key-wrong': 'La clé ne correspond pas à cette mémoire. Vérifiez que c’est bien la bonne clé.',
      'err.engine-unreachable': 'Le moteur de réponses (Ollama) ne répond pas. Vérifiez qu’il est lancé sur cet ordinateur.',
      'err.engine-error': 'Le moteur de réponses a renvoyé une erreur. Vérifiez le modèle choisi, puis réessayez.',
      'err.unknown': 'Une erreur inattendue est survenue. Rien n’a été perdu : réessayez, et si elle revient, ouvrez l’aide.',

      // --- Messages d'API (code renvoyé par le serveur) ---
      'api.host-refused': 'Adresse refusée : MAR n’accepte que les connexions depuis cet ordinateur.',
      'api.app-header-required': 'Requête refusée : elle ne vient pas de l’interface de MAR.',
      'api.origin-refused': 'Requête refusée : elle ne vient pas de cette page.',
      'api.bad-range': 'Période inconnue : choisissez aujourd’hui, 7 jours, 30 jours ou tout.',
      'api.tour-not-found': 'Échange introuvable.',
      'api.bad-vote': 'Retour invalide : un pouce haut ou bas sur un échange.',
      'api.mode-unknown': 'Mode inconnu : choisissez « débutant » ou « expert ».',
      'api.rag-unknown': 'Moteur de recherche inconnu.',
      'api.setting-unknown': 'Réglage inconnu : {key}.',
      'api.rag-unavailable': 'Ce moteur de recherche n’est pas disponible dans cette installation.',
      'api.window-range': 'La mémoire active doit être comprise entre {min} et {max} mots.',
      'api.session-id-invalid': 'Identifiant de conversation invalide.',
      'api.export-refused': 'Export refusé : {detail}',
      'api.audit-refused': 'Audit refusé : {detail}',
      'api.audit-missing': 'Aucun audit : cliquez d’abord sur « Exporter l’audit ».',
      'api.session-empty': 'Conversation vide ou inconnue.',
      'api.sha-invalid': 'Empreinte attendue invalide (64 caractères hexadécimaux).',
      'api.model-missing': 'Modèle manquant.',
      'api.message-too-long': 'Message vide ou trop long (maximum {max} caractères).',
      'api.turn-busy': 'Un échange est déjà en cours dans cette conversation.',
      'api.not-found': 'Introuvable.',
      'api.import-conflict': 'Une conversation de ce fichier existe déjà ici avec un contenu différent.',
      'api.ollama-unreachable': 'Ollama est injoignable sur cet ordinateur.',
      'api.manifest-unreadable': 'La liste des modèles est illisible.',
      'api.file-name-invalid': 'Nom de fichier invalide (lettres, chiffres, . _ - ; extension .gguf).',
      'api.file-exists': '{file} existe déjà.',
      'api.file-too-large': 'Fichier trop gros.',
      'api.disk-space-short': 'Espace disque insuffisant.',
      'api.not-gguf': 'Ce fichier n’est pas un GGUF (signature absente).',
      'api.upload-interrupted': 'Téléversement interrompu ({detail}).',
      'api.sha-mismatch': 'Empreinte différente de celle attendue (reçu {received}).',
      'api.model-name-invalid': 'Nom de modèle invalide (minuscules, chiffres, . _ : -).',
      'api.not-in-manifest': '{file} n’est pas dans la liste des modèles.',
      'api.file-changed': '{file} a changé depuis son téléversement : empreinte différente.',
      'api.ollama-blob-refused': 'Ollama a refusé le fichier (HTTP {status}).',
      'api.ollama-blob-check': 'Ollama a répondu HTTP {status} à la vérification du fichier.',
      'api.ollama-create-refused': 'Ollama a refusé la création du modèle (HTTP {status}) {detail}',
      'api.ollama-unreachable-at': 'Ollama injoignable sur {base} ({detail}).'
    },

    en: {
      'side.tagline': 'Your conversation memory, verified, on this computer',
      'side.new': 'New conversation',
      'side.modeTitle': 'Switch between simple and detailed mode',
      'side.modeBeginner': 'Mode: beginner',
      'side.modeExpert': 'Mode: expert',
      'side.models': 'Models',
      'side.settings': 'Settings',
      'engine.ready': 'Answer engine ready',
      'engine.regulated': ' · regulated mode',
      'engine.down': 'The answer engine is not responding: check that it is running.',

      'tabs.home': 'Home',
      'tabs.chat': 'Conversation',
      'tabs.memory': 'Memory',
      'tabs.proxy': 'Gateway',
      'tabs.help': 'Help',
      'stats.title': 'By the numbers',
      'stats.period': 'Period',
      'range.today': 'Today',
      'range.week': 'Last 7 days',
      'range.month': 'Last 30 days',
      'range.all': 'All',
      'range.labelToday': 'Today',
      'range.labelWeek': 'Last 7 days',
      'range.labelMonth': 'Last 30 days',
      'range.labelAll': 'All time',
      'stats.explain': 'Comparison: what the AI would have read without MAR, against what it actually read. Word counts are an estimate.',
      'stats.without': 'Without memory',
      'stats.with': 'With memory',
      'stats.headline': '{label}: ≈ {words} words saved · {checks}',
      'stats.compare': 'Without memory: ≈ {without} words · with memory: ≈ {withMem} words · saved: {pct}%',
      'stats.positive': ' · {pct}% positive feedback (your votes)',
      'stats.incomplete': ' · {count} (the engine did not return its counters)',
      'stats.detail': 'Detail: {json}',
      'home.proxyTitle': 'Gateway',
      'home.proxyText': 'It connects your AI apps to MAR: every exchange goes through it and is kept, verified.',
      'home.proxyHelp': 'Understand the gateway',
      'home.memTitle': 'Memory',
      'home.memText': 'Your memory lives in a single file you can copy, send, or import elsewhere. Nothing is overwritten on import.',
      'home.memOpen': 'Open memory',
      'home.activeTitle': 'Active memory',
      'home.activeText': 'The larger it is, the more text the AI reads at once, but the answer may be slower. MAR finds the rest in your memory.',
      'home.searchTitle': 'Search your conversations',
      'home.searchText': 'Choose how MAR finds the useful passages. The choice is kept; it changes neither your conversations nor your memory.',
      'home.toursTitle': 'Latest exchanges',
      'home.toursText': 'Give a thumbs-up: it helps you judge the answers, MAR does not interpret it.',
      'home.none': 'No exchanges yet.',
      'tour.unmeasured': 'savings not measured',
      'tour.saved': '≈ {words} words saved',
      'vote.up': 'Helpful',
      'vote.down': 'Not helpful',
      'mem.pillNone': '○ No archive',
      'mem.pillBad': '✗ Altered: a conversation no longer passes verification',
      'mem.pillOk': '✓ Verified: {n}',
      'mem.words': '· {n} words',
      'mem.buttonEco': 'Eco',
      'mem.buttonBalanced': 'Balanced',
      'mem.buttonDeep': 'Deep',
      'mem.buttonMax': 'Max',

      'win.label': 'Window',
      'win.words': 'words',
      'win.auto': 'Automatic choice',
      'win.autoTitle': 'MAR suggests the active memory for each question. If you set it yourself, your choice is what counts.',
      'chat.model': 'Model',
      'chat.activeMemory': 'Active memory:',
      'chat.intro': 'Choose a model, write, close the page, come back: the conversation is read again from your memory and verified again.',
      'chat.placeholder': 'Your message (Enter to send, Shift+Enter for a new line)',
      'chat.send': 'Send',
      'chat.noModel': 'No model selected: open “Models”.',
      'chat.thinking': 'The model is thinking… (the first message can take several seconds while the model loads)',
      'chat.saved': 'Saved and verified',
      'chat.notSaved': 'Answer not saved to disk',
      'chat.failed': 'Failed: {msg} Nothing was saved for this message.',
      'chat.altered': 'This conversation no longer passes verification. MAR changed nothing.',
      'chat.depth': 'depth {n}',
      'chat.expertMeta': ' · checkpoint {depth} · {hash}… · context {ctx}/{total} msg · prefill {tokens} tok',
      'badge.new': 'new',
      'badge.ok': 'verified',
      'badge.bad': 'altered',
      'badge.unsaved': 'not saved',
      'session.none': 'New conversation',

      'help.title': 'Understanding the gateway',
      'help.lead': 'In one minute, no jargon.',
      'help.noGateway': 'Without the gateway',
      'help.noGatewaySchema': 'You  -->  AI app  -->  Reply\n           (the conversation is erased when closed)',
      'help.gateway': 'With the gateway',
      'help.gatewaySchema': 'You  -->  MAR gateway  -->  AI app  -->  Reply\n           |                                       |\n           +--------- keeps a record (file) <-----+',
      'help.checks': 'What the gateway checks',
      'help.checksSchema': 'Each message  -->  [ intact? ]  --yes-->  sent to the model\n                      |\n                      +--no-->  set aside and flagged',
      'help.does': 'What it does',
      'help.does1': 'It filters: it only sends the model what it needs.',
      'help.does2': 'It bounds: the active memory sets how much text is read at once.',
      'help.does3': 'It verifies: each memory found is checked before it is used.',
      'help.does4': 'It seals: each exchange is added to the chain and can no longer be changed silently.',
      'help.doesnt': 'What it does not do',
      'help.doesnt1': 'It does not change the model: the model still answers.',
      'help.doesnt2': 'It guarantees that the memory has not been altered, not that what it contains is true.',
      'help.doesnt3': 'It does not make you change app: you keep yours.',
      'help.ticks': 'The three ticks',
      'help.tick1': 'intact: the memory file has not been modified.',
      'help.tick2': 'useful: the passages found helped the answer (your opinion, with the thumb).',
      'help.tick3': 'yours: you keep your conversations and export them whenever you like.',
      'help.more': 'Going further: the README.md file in the repository describes the format and guarantees in detail.',

      'memory.title': 'Memory',
      'memory.intro': 'Your memory lives in a single .mar file: you can copy it, send it, import it on another device. Nothing is overwritten on import.',
      'memory.export': 'Export',
      'memory.exportAll': 'Include my whole history (all conversations)',
      'memory.importTitle': 'Import',
      'memory.dropText': 'Drop a .mar file here, or',
      'memory.open': 'Open…',
      'memory.empty': 'No archive yet. A conversation will appear here after its first exchange.',
      'memory.expertTitle': 'Detailed log (expert mode)',
      'memory.expertText': 'For each turn of the open conversation: the input actually sent to the model, its answer, the checkpoint fingerprint and the declared model. The log chain is verified when displayed. It proves these records are consistent, not what the model actually processed.',
      'memory.showTurns': 'Show turns',
      'memory.exportAudit': 'Export audit',
      'memory.downloadAudit': 'Download memoire.audit.zip',
      'memory.exportNeedSession': 'Open a conversation, or tick “Include my whole history”.',
      'memory.exportFound': 'I found {sessions} ({messages} in total). Include everything in the file?',
      'memory.mediaFound': 'I found {media}. Include them in the file (larger)?\nOK: include them.  Cancel: keep only their fingerprint (lighter).',
      'memory.exportSaved': '✓ File saved: {sessions}, {messages}.',
      'memory.importChecking': 'Checking {file}…',
      'memory.keepLocal': 'A conversation from this file already exists here with different content.\n\nKeep my local version of this conversation and import the rest?',
      'memory.importOk': '✓ Verified · {imported} ({added}).',
      'memory.importRefused': 'import refused',
      'common.error': 'Error {status}',
      'memory.importKept': ' {kept}.',
      'memory.importMissing': ' {missing}.',
      'memory.auditGenerating': 'Generating…',
      'memory.auditOk': '✓ Audit generated and verified again: {turns}, of which {journaled} with a logged input. Folder: {dir}',
      'memory.turnsOpenFirst': 'Open a conversation first.',
      'memory.turnsOk': '✓ Log intact: {n}',
      'memory.turnsBad': '✗ Log altered: {error}',
      'memory.noModel': 'model not declared',
      'memory.inputSent': 'Input sent to the model (window {window}):',
      'memory.answer': 'Answer:',
      'memory.verification': 'Verification (expert):',
      'memory.checkpointNotSealed': 'not sealed',
      'memory.checkpointLine': 'checkpoint {cp}\ninput {input}\noutput {output}',

      'px.title': 'Gateway',
      'px.intro': 'Lets you use MAR with other apps (Cursor, Chatbox, etc.). Your exchanges go through MAR and are kept.',
      'px.inactive': 'Inactive',
      'px.active': 'Active',
      'px.start': 'Start the gateway',
      'px.stop': 'Stop the gateway',
      'px.copy': 'Copy',
      'px.copied': 'Copied ✓',
      'px.info': 'In your app, choose “OpenAI compatible” and paste the address above (the key can be anything).',
      'px.upstream': 'Target API: {upstream}{key} · active memory {window} tokens.',
      'px.keyRead': ' (key read from the environment)',

      'rag.used': 'Engine in use: {engine}',
      'rag.configureAdvanced': 'Configure an advanced engine',
      'rag.fallback': '{from} is not available: {to} is used instead.',
      'rag.none': 'No search engine is available: only the latest exchanges are sent.',
      'rag.classique.label': 'Classic',
      'rag.classique.help': 'Finds the exact words in your conversations. No installation, works everywhere.',
      'rag.classique.unavailable': 'This Node version does not provide the built-in search database (Node 22.5 or later is required).',
      'rag.classique.expert': 'Index in the data folder (rag/index.sqlite), rebuilt from the sealed memory. Nothing in the memory is changed.',
      'rag.intelligent.label': 'Smart',
      'rag.intelligent.help': 'Understands meaning (car ≈ vehicle), needs ~120 MB to download.',
      'rag.intelligent.unavailable': 'Coming soon: the model download is not connected in this version yet.',
      'rag.intelligent.expert': 'Not shipped in this version: installation is optional and the model has not been tested here.',
      'rag.jeu.label': 'Video game',
      'rag.jeu.help': 'For game developers: direct selection by the identifier provided by the game engine.',
      'rag.jeu.unavailable': 'For game developers. No game adapter is configured.',
      'rag.jeu.expert': 'Enabled only if a game adapter is configured.',
      'rag.personnalise.label': 'Custom',
      'rag.personnalise.help': 'An engine you or your team plug in (Qdrant, Chroma, LlamaIndex…).',
      'rag.personnalise.unavailable': 'No custom engine is connected yet.',
      'rag.personnalise.expert': 'Plugin loaded at startup from the MAR_APP_RAG variable.',
      'rag.expertEngine': ' · {engine}{note}',

      'models.title': 'Models',
      'models.intro': 'Upload a .gguf file. It is checked before being registered in Ollama. Quantized models weigh a few GB: keep the page open during the upload.',
      'models.expectedLabel': 'Expected SHA-256 fingerprint (optional)',
      'models.expectedPlaceholder': '64 hexadecimal characters',
      'models.upload': 'Upload',
      'models.close': 'Close',
      'models.available': 'Available',
      'models.pickFile': 'Choose a .gguf file.',
      'models.received': 'Received and verified. Registering in the engine…',
      'models.ready': 'Model ready: {model}',
      'models.keptButRefused': 'File kept, but the engine refused: {msg}',
      'models.connectionLost': 'Connection lost: start the upload again.',
      'models.refused': 'Refused: {msg}',
      'models.engine': 'Engine · {name}',
      'models.uploaded': 'Uploaded · {file} · {size} GB',
      'models.none': 'No model yet.',
      'models.noneSelect': 'no model',
      'models.noSelection': 'No model',

      'onb.previous': 'Previous',
      'onb.next': 'Next',
      'onb.start': 'Start',
      'onb.title1': 'Welcome to MAR',
      'onb.text1': 'MAR keeps your conversations in a file you control, on this computer.',
      'onb.title2': 'A verified memory',
      'onb.text2': 'Each exchange is added to the chain and verified. If someone changes the memory in secret, MAR sees it.',
      'onb.title3': 'You choose',
      'onb.text3': 'Beginner mode is enough for the essentials. Expert mode shows the details. Switch whenever you like, bottom left.',

      'settings.title': 'Settings',
      'settings.language': 'Language',
      'settings.languageHelp': 'The choice is kept in this browser. The page reloads to apply it.',
      'settings.close': 'Close',
      'settings.fr': 'Français',
      'settings.en': 'English',

      'check.one': 'successful check',
      'check.many': 'successful checks',
      'conv.one': 'conversation',
      'conv.many': 'conversations',
      'msg.one': 'message',
      'msg.many': 'messages',
      'turn.one': 'turn',
      'turn.many': 'turns',
      'media.one': 'media item',
      'media.many': 'media items',
      'unmeasured.one': 'unmeasured exchange',
      'unmeasured.many': 'unmeasured exchanges',
      'kept.one': 'local conversation kept',
      'kept.many': 'local conversations kept',
      'added.one': 'message added',
      'added.many': 'messages added',
      'missing.one': 'missing media item',
      'missing.many': 'missing media items',
      'imported.one': 'conversation imported',
      'imported.many': 'conversations imported',
      'image.one': 'image',
      'image.many': 'images',

      'err.port-busy': 'Port {port} is already in use. Do you want MAR to choose another one?',
      'err.no-write-access': 'MAR cannot write to the memory folder{dir}. Check the permissions of this folder.',
      'err.disk-full': 'The disk is full: MAR can no longer save. Free some space, then try again.',
      'err.file-altered': 'This memory file has been changed or damaged, so MAR cannot open it. Nothing in your memory was changed.',
      'err.file-version': 'This file comes from a newer version of MAR. Update MAR to open it.',
      'err.key-missing': 'This memory is protected by a key. Add your key to continue.',
      'err.key-wrong': 'The key does not match this memory. Check that it is the right key.',
      'err.engine-unreachable': 'The answer engine (Ollama) is not responding. Check that it is running on this computer.',
      'err.engine-error': 'The answer engine returned an error. Check the chosen model, then try again.',
      'err.unknown': 'An unexpected error occurred. Nothing was lost: try again, and if it comes back, open help.',

      'api.host-refused': 'Address refused: MAR only accepts connections from this computer.',
      'api.app-header-required': 'Request refused: it does not come from the MAR interface.',
      'api.origin-refused': 'Request refused: it does not come from this page.',
      'api.bad-range': 'Unknown period: choose today, 7 days, 30 days or all.',
      'api.tour-not-found': 'Exchange not found.',
      'api.bad-vote': 'Invalid feedback: a thumb up or down on an exchange.',
      'api.mode-unknown': 'Unknown mode: choose “beginner” or “expert”.',
      'api.rag-unknown': 'Unknown search engine.',
      'api.setting-unknown': 'Unknown setting: {key}.',
      'api.rag-unavailable': 'This search engine is not available in this installation.',
      'api.window-range': 'The active memory must be between {min} and {max} words.',
      'api.session-id-invalid': 'Invalid conversation identifier.',
      'api.export-refused': 'Export refused: {detail}',
      'api.audit-refused': 'Audit refused: {detail}',
      'api.audit-missing': 'No audit yet: first click “Export audit”.',
      'api.session-empty': 'Empty or unknown conversation.',
      'api.sha-invalid': 'Invalid expected fingerprint (64 hexadecimal characters).',
      'api.model-missing': 'Missing model.',
      'api.message-too-long': 'Empty or too long message (maximum {max} characters).',
      'api.turn-busy': 'An exchange is already running in this conversation.',
      'api.not-found': 'Not found.',
      'api.import-conflict': 'A conversation from this file already exists here with different content.',
      'api.ollama-unreachable': 'Ollama is not reachable on this computer.',
      'api.manifest-unreadable': 'The model list cannot be read.',
      'api.file-name-invalid': 'Invalid file name (letters, digits, . _ - ; extension .gguf).',
      'api.file-exists': '{file} already exists.',
      'api.file-too-large': 'File too large.',
      'api.disk-space-short': 'Not enough disk space.',
      'api.not-gguf': 'This file is not a GGUF (signature missing).',
      'api.upload-interrupted': 'Upload interrupted ({detail}).',
      'api.sha-mismatch': 'Fingerprint differs from the expected one (received {received}).',
      'api.model-name-invalid': 'Invalid model name (lowercase, digits, . _ : -).',
      'api.not-in-manifest': '{file} is not in the model list.',
      'api.file-changed': '{file} changed since upload: fingerprint differs.',
      'api.ollama-blob-refused': 'Ollama refused the file (HTTP {status}).',
      'api.ollama-blob-check': 'Ollama answered HTTP {status} when checking the file.',
      'api.ollama-create-refused': 'Ollama refused to create the model (HTTP {status}) {detail}',
      'api.ollama-unreachable-at': 'Ollama not reachable at {base} ({detail}).'
    }
  };

  // Mots comptés : chaque nom a une clé « .one » et une clé « .many », pour que chaque langue garde son propre accord.
  const COUNTED = ['check', 'conv', 'msg', 'turn', 'media', 'unmeasured', 'kept', 'added', 'missing', 'imported', 'image'];

  let current = null;

  function detect(navLang) {
    return String(navLang || '').toLowerCase().startsWith('fr') ? 'fr' : 'en';
  }

  function stored() {
    try { const v = localStorage.getItem(STORE_KEY); return LANGS.includes(v) ? v : null; } catch (e) { return null; }
  }

  /** Langue active : le choix mémorisé, sinon la langue du navigateur. */
  function lang() {
    if (current) return current;
    current = stored() || detect(typeof navigator !== 'undefined' ? navigator.language : '');
    return current;
  }

  /** Enregistre le choix de la personne. Une langue inconnue est refusée (rien n'est changé). */
  function setLang(l) {
    if (!LANGS.includes(l)) return false;
    try { localStorage.setItem(STORE_KEY, l); } catch (e) { /* stockage indisponible : le choix vaut pour cette page seulement */ }
    current = l;
    return true;
  }

  function has(key, l) {
    return Object.prototype.hasOwnProperty.call(DICT[l || lang()], key);
  }

  /** Texte d'une clé dans la langue active, repli sur le français, puis sur la clé elle-même. */
  function t(key, params) {
    const l = lang();
    let s = has(key, l) ? DICT[l][key] : (has(key, 'fr') ? DICT.fr[key] : key);
    if (params) s = s.replace(/\{(\w+)\}/g, (m, name) => (Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : m));
    return s;
  }

  /**
   * Nombre suivi du mot au bon pluriel : plural(3, 'check') → « 3 vérifications réussies » / « 3 successful checks ».
   * Règle française : le singulier vaut jusqu'à 1 inclus (0 vérification). Règle anglaise : le pluriel vaut pour 0 (0 checks).
   */
  function plural(n, word) {
    if (!COUNTED.includes(word)) throw new Error('mot compté inconnu : ' + word);
    const many = lang() === 'fr' ? n > 1 : n !== 1;
    return n + ' ' + t(word + (many ? '.many' : '.one'));
  }

  /** Message à afficher pour une réponse d'erreur : kind (erreur humaine), code (API) ou texte d'origine. */
  function messageOf(data, fallback) {
    // Paramètres absents : vides (un {port} resterait affiché tel quel sinon).
    const params = Object.assign({ dir: '', port: '' }, data && data.params);
    if (data && data.kind && has('err.' + data.kind)) return t('err.' + data.kind, params);
    if (data && data.code && has('api.' + data.code)) return t('api.' + data.code, params);
    return (data && data.error) || fallback;
  }

  /** Remplit les éléments de la page : data-i18n (texte), data-i18n-title, data-i18n-placeholder. */
  function applyStatic(doc) {
    const l = lang();
    doc.documentElement.lang = l;
    doc.querySelectorAll('[data-i18n]').forEach((el) => { el.textContent = t(el.dataset.i18n); });
    doc.querySelectorAll('[data-i18n-title]').forEach((el) => el.setAttribute('title', t(el.dataset.i18nTitle)));
    doc.querySelectorAll('[data-i18n-placeholder]').forEach((el) => el.setAttribute('placeholder', t(el.dataset.i18nPlaceholder)));
    return l;
  }

  /** Langue des dates et des nombres formatés. */
  function locale() { return lang() === 'fr' ? 'fr-FR' : 'en-US'; }

  return { LANGS, DICT, STORE_KEY, detect, lang, setLang, has, t, plural, messageOf, applyStatic, locale };
});
