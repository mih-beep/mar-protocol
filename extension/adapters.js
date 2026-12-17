// Adaptateurs : où trouver les questions et les réponses dans la page de chaque site.
//
// ATTENTION : ces sélecteurs sont des HYPOTHÈSES. Ils n'ont pas été vérifiés dans un navigateur réel
// (l'environnement de développement n'y avait pas accès) et ces sites changent souvent leur structure.
// Si un sélecteur ne correspond plus, l'extension n'observe simplement rien pour ce site : elle ne plante pas
// et n'invente aucun échange. À vérifier avec les outils de développement avant de vous y fier.
//
// Règle de pairage : une observation n'est envoyée que si le nombre de questions égale celui des réponses,
// et seulement une fois la génération terminée (élément « busy » absent).
//
// Script classique (pas de module) : chargé avant content.js par manifest.json.
var MARAdapters = {
  'claude.ai': {
    user: '[data-testid="user-message"]',
    assistant: '.font-claude-message',
    busy: 'button[aria-label="Stop response"]'
  },
  'chatgpt.com': {
    user: '[data-message-author-role="user"]',
    assistant: '[data-message-author-role="assistant"]',
    busy: 'button[data-testid="stop-button"]'
  },
  'chat.openai.com': {
    user: '[data-message-author-role="user"]',
    assistant: '[data-message-author-role="assistant"]',
    busy: 'button[data-testid="stop-button"]'
  },
  'gemini.google.com': {
    user: 'user-query',
    assistant: 'model-response',
    busy: 'button[aria-label*="Arrêter"], button[aria-label*="Stop"]'
  }
};
