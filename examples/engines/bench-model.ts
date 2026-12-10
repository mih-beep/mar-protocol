/**
 * Branche un vrai moteur sur le benchmark : prefill et TTFT réellement mesurés.
 *   MAR_ENGINE=ollama MAR_MODEL=llama3.2 npm run bench -- --model ./examples/engines/bench-model.ts --steps 20 --budget 2000
 * Les mêmes variables que chat-session.ts (MAR_ENGINE, MAR_MODEL, MAR_BASE_URL, MAR_API_KEY) s'appliquent.
 * Chaque appel envoie le contexte sélectionné et demande peu de tokens : on mesure surtout le prefill et le TTFT.
 */
import { createEngine } from './engine.js';
import { estimateTokens, type BenchModel } from '../../bench/shared.js';

const engine = createEngine();

const model: BenchModel = {
  name: `moteur ${engine.name}`,
  async run(prompt) {
    const r = await engine.chat([...prompt.map((content) => ({ role: 'user' as const, content })), { role: 'user', content: 'Réponds par un mot.' }], { maxTokens: 4 });
    return { prefillTokens: r.promptTokens ?? prompt.reduce((n, m) => n + estimateTokens(m), 0), ttftMs: r.ttftMs, text: r.text };
  }
};
export default model;
