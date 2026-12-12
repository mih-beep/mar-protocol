// test-real-words.ts
import { MAROllama, MARContentStore } from 'mar-protocol';

async function run(label: string, useMAR: boolean) {
  console.log(`\n=== ${label} ===`);
  const store = new MARContentStore({ dir: `./mar-store-${label}` });
  const mar = new MAROllama({
    model: 'qwen2.5:0.5b',
    store,
    budgetTokens: useMAR ? 300 : 100_000,  // 100k = "tout l'historique"
  });

  const turns = [
    "Mon code secret est 4242.",
    "Quel temps fait-il à Paris ?",
    "Raconte une blague courte.",
    "Quel est mon code secret ?",
    "Rappelle-moi le code, s'il te plaît.",
    "Encore une fois, quel est mon code ?",
  ];

  for (let i = 0; i < turns.length; i++) {
    const turn = await mar.chat('session-test', turns[i]);
    console.log(
      `[Tour ${i + 1}] promptTokens=${turn.promptTokens}  ` +
      `réponse="${turn.text.slice(0, 80)}…"`
    );
  }
}

(async () => {
  await run('sans-mar', false);
  await run('avec-mar', true);
})();
