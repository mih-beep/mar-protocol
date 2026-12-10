/** Éléments communs du benchmark (évite un import circulaire avec les modèles chargés dynamiquement). */
export interface BenchModel {
  name: string;
  /** `prompt` : messages sélectionnés. Rend la réponse (si le moteur en produit une) et ses mesures. */
  run(prompt: readonly string[]): Promise<{ prefillTokens: number; ttftMs?: number; text?: string }>;
}

export const estimateTokens = (s: string): number => Math.ceil(Buffer.byteLength(s, 'utf8') / 4);

export const countingModel: BenchModel = {
  name: 'compteur (sans moteur)',
  run: async (prompt) => ({ prefillTokens: prompt.reduce((n, m) => n + estimateTokens(m), 0) })
};

/** Sélection bornée commune aux deux bras : les derniers messages qui tiennent dans le budget. */
export function selectBounded(history: readonly string[], budgetTokens: number): string[] {
  const out: string[] = [];
  let used = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    const t = estimateTokens(history[i]);
    if (used + t > budgetTokens && out.length > 0) break;
    out.unshift(history[i]);
    used += t;
  }
  return out;
}

