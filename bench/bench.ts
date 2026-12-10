/**
 * Benchmark MAR : avec / sans MAR, MÊME couche de sélection, MÊME modèle, MÊME tâche longue.
 *
 *   npm run bench -- --steps 100 --budget 4000 --interval 1
 *   npm run bench -- --model ./examples/engines/bench-model.ts   (moteur réel : TTFT et tokens de prefill mesurés)
 *
 * Ce que ce banc mesure RÉELLEMENT : coût de scellement, de vérification, de sauvegarde et de restauration de MAR ;
 * et, via une simulation de pannes, le travail perdu avec et sans reprise vérifiée.
 * Ce qu'il ne peut PAS mesurer sans moteur : TTFT et prefill. Sans `--model`, le « modèle » ne fait que compter des
 * tokens (estimation octets/4) : les deux bras reçoivent le même prompt, donc le même prefill PAR CONSTRUCTION.
 * Le gain « tokens » vient de la sélection bornée, que les deux bras partagent ; MAR n'y change rien.
 */
import { performance } from 'node:perf_hooks';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { MARAgent, MARContentStore, MARStorage, marVerifyChain } from '../src/index.js';

import { estimateTokens, selectBounded, countingModel, type BenchModel } from './shared.js';
export { estimateTokens, selectBounded, countingModel, type BenchModel };

function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const stat = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const at = (q: number) => s[Math.min(s.length - 1, Math.floor(q * s.length))];
  return { mean: xs.reduce((a, b) => a + b, 0) / xs.length, p50: at(0.5), p95: at(0.95), max: s[s.length - 1] };
};

export interface BenchOptions { steps: number; budget: number; interval: number; seed: number; model: BenchModel }

export async function runBench(o: BenchOptions) {
  const rnd = prng(o.seed);
  const stepText = Array.from({ length: o.steps }, (_, i) => `étape ${i} : ` + 'x'.repeat(200 + Math.floor(rnd() * 1000)));
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-bench-'));
  const file = path.join(tmp, 'state.json');

  // --- 1. Tâche complète, deux bras, même sélection ------------------------------------------
  const plain: string[] = [];
  let plainPrefill = 0, marPrefill = 0, naivePrefill = 0;
  const ttftPlain: number[] = [], ttftMar: number[] = [];
  const store = new MARContentStore();
  const agent = new MARAgent({ onSeal: store.onSeal });
  const sealMs: number[] = [];
  let pending = 0;
  const marHistory: string[] = [];

  for (let i = 0; i < o.steps; i++) {
    const a = await o.model.run(selectBounded(plain, o.budget));
    plainPrefill += a.prefillTokens; if (a.ttftMs !== undefined) ttftPlain.push(a.ttftMs);
    plain.push(stepText[i]);

    const b = await o.model.run(selectBounded(marHistory, o.budget));
    marPrefill += b.prefillTokens; if (b.ttftMs !== undefined) ttftMar.push(b.ttftMs);
    marHistory.push(stepText[i]);
    agent.addMessage('t', stepText[i]); pending++;
    if (pending >= o.interval || i === o.steps - 1) {
      const t0 = performance.now();
      agent.createMemoryCheckpoint('t', `étape ${i}`);
      sealMs.push(performance.now() - t0);
      pending = 0;
    }
    naivePrefill += plain.slice(0, -1).reduce((n, m) => n + estimateTokens(m), 0); // relire tout l'historique (référence naïve)
  }

  // --- 2. Coûts de MAR à pleine profondeur ----------------------------------------------------
  const head = store.headOf('t')!;
  const t1 = performance.now(); marVerifyChain(head, store.lookup); const verifyChainMs = performance.now() - t1;
  const t2 = performance.now(); store.fullHistory('t'); const fullHistoryMs = performance.now() - t2;
  const storage = new MARStorage(file, { backup: true });
  const t3 = performance.now(); await storage.save(store.exportState()); const saveMs = performance.now() - t3;
  const bytes = (await fs.stat(file)).size;
  const t4 = performance.now();
  const snap = await new MARStorage(file).load();
  const restored = new MARContentStore(); restored.importState(snap!);
  const agent2 = new MARAgent(); agent2.restoreTab('t', restored.headOf('t')!, restored.lookup);
  const restoreMs = performance.now() - t4;
  const exact = JSON.stringify(restored.fullHistory('t')) === JSON.stringify(stepText);

  // --- 3. Pannes : travail perdu, sans / avec reprise vérifiée ---------------------------------
  const cost = stepText.map(estimateTokens);
  const total = cost.reduce((a, b) => a + b, 0);
  const lostNo: number[] = [], lostMar: number[] = [];
  for (let k = 1; k < o.steps; k++) { // panne pendant l'étape k : les étapes 0..k-1 étaient terminées
    lostNo.push(cost.slice(0, k).reduce((a, b) => a + b, 0) / total);
    const lastCheckpointed = Math.floor(k / o.interval) * o.interval; // étapes < ce nombre sont scellées
    lostMar.push(cost.slice(lastCheckpointed, k).reduce((a, b) => a + b, 0) / total);
  }
  await fs.rm(tmp, { recursive: true });

  return {
    config: { steps: o.steps, budgetTokens: o.budget, checkpointEveryNSteps: o.interval, seed: o.seed, model: o.model.name },
    prefill: {
      withoutMar: plainPrefill, withMar: marPrefill, identical: plainPrefill === marPrefill,
      naiveRereadAll: naivePrefill, boundedSelectionVsNaive: +(naivePrefill / Math.max(1, plainPrefill)).toFixed(2),
      note: 'identique par construction : la sélection est commune ; le gain vient de la sélection, pas de MAR'
    },
    ttftMs: ttftPlain.length ? { withoutMar: stat(ttftPlain), withMar: stat(ttftMar) } : 'non mesuré (aucun moteur : utilisez --model)',
    marOverhead: {
      sealMsPerCheckpoint: stat(sealMs), verifyChainMs: +verifyChainMs.toFixed(3), verifiedFullHistoryMs: +fullHistoryMs.toFixed(3),
      saveMsFullState: +saveMs.toFixed(3), stateFileBytes: bytes, restoreAndVerifyMs: +restoreMs.toFixed(3), restoreExact: exact
    },
    failureModel: {
      note: 'modèle de simulation, pas une mesure d\'agent réel : panne uniforme sur les étapes, coût d\'une étape = ses tokens',
      lostWorkFractionWithoutMar: +stat(lostNo).mean.toFixed(4),
      lostWorkFractionWithMar: +stat(lostMar).mean.toFixed(4)
    }
  };
}

function arg(name: string, def: string): string {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

async function main() {
  const modelPath = arg('model', '');
  const model: BenchModel = modelPath ? (await import(pathToFileURL(path.resolve(modelPath)).href)).default : countingModel;
  const res = await runBench({
    steps: Number(arg('steps', '100')), budget: Number(arg('budget', '4000')),
    interval: Number(arg('interval', '1')), seed: Number(arg('seed', '1')), model
  });
  console.log(JSON.stringify(res, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
