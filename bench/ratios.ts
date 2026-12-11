/**
 * Ratios MESURÉS : ce que MAR change, et ce qu'il ne change pas. Aucun chiffre n'est supposé sauf ceux que vous
 * passez en paramètre et qui sont rappelés dans la sortie (taille du KV cache par token, vitesse de prefill).
 *
 *   npm run bench:ratios                                   # 100 000 tokens d'historique, 4 000 sélectionnés
 *   npm run bench:ratios -- --history-tokens 1000000 --markdown
 *   npm run bench:ratios -- --prefill-tok-per-s 3000       # votre vitesse de prefill mesurée : donne le surcoût de vérification relatif
 *
 * Paramètres : --history-tokens N  --select-tokens k  --msg-tokens m  --kv-bytes-per-token B  --prefill-tok-per-s R  --markdown
 * Le token est estimé à 4 octets (comme le reste du banc). Les mesures de mémoire utilisent le tas JavaScript (heapUsed) :
 * elles valent pour cette implémentation du SDK, pas pour un moteur C++.
 */
import { performance } from 'node:perf_hooks';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as v8 from 'node:v8';
import * as vm from 'node:vm';
import { pathToFileURL } from 'node:url';
import { MARAgent, MARContentStore, MARStorage, marHash, marVerifyChain } from '../src/index.js';
import { estimateTokens, selectBounded } from './shared.js';

v8.setFlagsFromString('--expose_gc');
const gc = vm.runInNewContext('gc') as () => void;

export interface RatioOptions {
  historyTokens: number;
  selectTokens: number;
  msgTokens: number;
  /** Octets de KV cache par token. Défaut : Llama 3.1 8B en fp16 = 2 x 32 couches x 8 têtes KV x 128 x 2 octets. */
  kvBytesPerToken: number;
  /** Vitesse de prefill de VOTRE moteur, en tokens/s. Optionnelle : sans elle, aucun ratio de temps n'est calculé. */
  prefillTokPerS?: number;
  seed?: number;
}

function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Octets de tas retenus par ce que `make` renvoie (mesure par différence, après ramasse-miettes). */
function retained<T>(make: () => T): { bytes: number; keep: T } {
  gc(); gc();
  const before = process.memoryUsage().heapUsed;
  const keep = make();
  gc(); gc();
  return { bytes: process.memoryUsage().heapUsed - before, keep };
}

function median(f: () => void, runs = 7): number {
  const t: number[] = [];
  f(); f(); // échauffement (JIT)
  for (let i = 0; i < runs; i++) { const s = performance.now(); f(); t.push(performance.now() - s); }
  return t.sort((a, b) => a - b)[Math.floor(runs / 2)];
}

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz ';
function makeMessages(count: number, bytesEach: number, rnd: () => number): string[] {
  return Array.from({ length: count }, (_, i) => {
    const chars: string[] = [`m${i}:`];
    while (chars.length < bytesEach) chars.push(ALPHABET[Math.floor(rnd() * ALPHABET.length)]);
    return chars.join(''); // concaténation réelle : pas de chaîne partagée ou paresseuse
  });
}

export async function measureRatios(o: RatioOptions) {
  const count = Math.max(2, Math.round(o.historyTokens / o.msgTokens) & ~1); // nombre pair : 2 messages par tour
  const bytesEach = o.msgTokens * 4;

  // --- données : même historique pour les deux bras -------------------------------------------
  const plainMeasure = retained(() => makeMessages(count, bytesEach, prng(o.seed ?? 1)));
  const history = plainMeasure.keep;
  const textBytes = history.reduce((n, m) => n + Buffer.byteLength(m, 'utf8'), 0);
  const totalTokens = history.reduce((n, m) => n + estimateTokens(m), 0);

  // Le store reçoit ses PROPRES chaînes (même contenu, objets distincts) : sinon il partagerait celles du tableau et
  // sa mesure omettrait le texte lui-même.
  const storeMeasure = retained(() => {
    const store = new MARContentStore();
    const agent = new MARAgent({ onSeal: store.onSeal });
    const own = makeMessages(count, bytesEach, prng(o.seed ?? 1));
    for (let i = 0; i < own.length; i += 2) {
      agent.addMessage('t', own[i]);
      agent.addMessage('t', own[i + 1]);
      agent.createMemoryCheckpoint('t', `tour ${i / 2}`);
    }
    return store;
  });
  const store = storeMeasure.keep;
  const head = store.headOf('t')!;
  const checkpoints = history.length / 2;

  // --- 1. prefill : naïf / sélection seule / sélection + MAR -----------------------------------
  const selectedPlain = selectBounded(history, o.selectTokens);
  const verified = store.fullHistory('t');
  const selectedMar = selectBounded(verified, o.selectTokens);
  const tokensOf = (xs: readonly string[]) => xs.reduce((n, m) => n + estimateTokens(m), 0);
  const sel = tokensOf(selectedPlain);
  const selMar = tokensOf(selectedMar);
  const sameSelection = JSON.stringify(selectedPlain) === JSON.stringify(selectedMar);

  // --- 2. mémoire d'un agent inactif ------------------------------------------------------------
  const hashStrings = retained(() => Array.from({ length: 20000 }, (_, i) => marHash('p' + i)));
  const pointerHashBytes = hashStrings.bytes / 20000;
  const cps = retained(() => Array.from({ length: 2000 }, (_, i) => ({ ...head, summary: 's' + i })));
  const pointerCheckpointBytes = cps.bytes / 2000;

  // --- 3. coût de vérification -------------------------------------------------------------------
  const chainVerifyMs = median(() => { marVerifyChain(head, store.lookup); });
  const fullHistoryMs = median(() => { store.fullHistory('t'); });
  // lecture vérifiée de la seule queue : les lots dont les messages composent la sélection
  const tailBatches = Math.ceil(selectedPlain.length / 2);
  const tailMs = median(() => {
    marVerifyChain(head, store.lookup);
    let cp: ReturnType<MARContentStore['lookup']> = head;
    for (let i = 0; i < tailBatches && cp; i++) {
      store.contentOf(cp.hash);
      cp = cp.parentHash ? store.lookup(cp.parentHash) : undefined;
    }
  });
  const oneMb = 'x'.repeat(1 << 20);
  const hashMs = median(() => { marHash(oneMb); }, 11);

  // --- 4. réhydratation depuis le disque ---------------------------------------------------------
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-ratios-'));
  const file = path.join(dir, 'state.json');
  const storage = new MARStorage(file);
  const t0 = performance.now(); await storage.save(store.exportState()); const saveMs = performance.now() - t0;
  const stateFileBytes = (await fs.stat(file)).size;
  const t1 = performance.now();
  const snap = await new MARStorage(file).load();
  const restored = new MARContentStore(); restored.importState(snap!);
  const rehydrateMs = performance.now() - t1;
  await fs.rm(dir, { recursive: true });

  const prefillMsOfSelection = o.prefillTokPerS ? (sel / o.prefillTokPerS) * 1000 : undefined;
  return {
    environment: { node: process.version, cpu: os.cpus()[0]?.model ?? 'inconnu', platform: `${os.platform()} ${os.arch()}`, date: new Date().toISOString().slice(0, 10) },
    parameters: { historyTokens: totalTokens, selectTokens: o.selectTokens, messageTokens: o.msgTokens, messages: history.length, checkpoints, kvBytesPerToken: o.kvBytesPerToken, prefillTokPerS: o.prefillTokPerS ?? null, tokenEstimate: 'octets / 4' },
    prefill: {
      naiveTokens: totalTokens,
      selectedTokens: sel,
      selectedTokensWithMar: selMar,
      gainSelectionVsNaive: +(totalTokens / sel).toFixed(2),
      gainMarVsSelectionAlone: +(sel / selMar).toFixed(2),
      identicalSelection: sameSelection
    },
    kvCache: {
      naiveBytes: totalTokens * o.kvBytesPerToken,
      selectedBytes: sel * o.kvBytesPerToken,
      gainSelectionVsNaive: +(totalTokens / sel).toFixed(2)
    },
    idleMemory: {
      plainHistoryHeapBytes: plainMeasure.bytes,
      marStoreHeapBytes: storeMeasure.bytes,
      marStoreOverPlain: +(storeMeasure.bytes / plainMeasure.bytes).toFixed(2),
      textBytes,
      pointerHashHeapBytes: +pointerHashBytes.toFixed(1),
      pointerCheckpointHeapBytes: +pointerCheckpointBytes.toFixed(1),
      ratioPlainHistoryOverPointer: Math.round(plainMeasure.bytes / pointerHashBytes),
      rehydrateFromDiskMs: +rehydrateMs.toFixed(2),
      saveMs: +saveMs.toFixed(2),
      stateFileBytes
    },
    verification: {
      sha256MBps: Math.round(1000 / hashMs),
      chainVerifyMs: +chainVerifyMs.toFixed(3),
      verifiedFullHistoryMs: +fullHistoryMs.toFixed(3),
      verifiedTailReadMs: +tailMs.toFixed(3),
      tailCheckpointsRead: tailBatches,
      fullOverTail: +(fullHistoryMs / tailMs).toFixed(1),
      prefillMsOfSelection: prefillMsOfSelection === undefined ? null : +prefillMsOfSelection.toFixed(1),
      verifiedTailOverPrefill: prefillMsOfSelection === undefined ? null : +(tailMs / prefillMsOfSelection).toFixed(5),
      verifiedFullOverPrefill: prefillMsOfSelection === undefined ? null : +(fullHistoryMs / prefillMsOfSelection).toFixed(5)
    }
  };
}

const human = (b: number) => (b >= 2 ** 30 ? `${(b / 2 ** 30).toFixed(1)} Go` : b >= 2 ** 20 ? `${(b / 2 ** 20).toFixed(1)} Mo` : b >= 1024 ? `${(b / 1024).toFixed(1)} Ko` : `${Math.round(b)} o`);

export function toMarkdown(r: Awaited<ReturnType<typeof measureRatios>>): string {
  const p = r.prefill, k = r.kvCache, m = r.idleMemory, v = r.verification, q = r.parameters;
  const rows = [
    `Mesuré le ${r.environment.date} sur ${r.environment.cpu} (${r.environment.platform}, Node ${r.environment.node}). Historique : ${q.historyTokens.toLocaleString('fr-FR')} tokens estimés (${q.messages} messages, ${q.checkpoints} checkpoints) ; sélection : ${q.selectTokens.toLocaleString('fr-FR')} tokens.`,
    '',
    '| Grandeur | Sans sélection | Avec sélection bornée | Avec sélection + MAR | Gain dû à MAR |',
    '| :--- | :--- | :--- | :--- | :--- |',
    `| Tokens de prefill par tour | ${p.naiveTokens.toLocaleString('fr-FR')} | ${p.selectedTokens.toLocaleString('fr-FR')} (${p.gainSelectionVsNaive}x moins) | ${p.selectedTokensWithMar.toLocaleString('fr-FR')} | **${p.gainMarVsSelectionAlone}x** (la sélection est la même) |`,
    `| KV cache d'un agent actif (${human(q.kvBytesPerToken)}/token, hypothèse) | ${human(k.naiveBytes)} | ${human(k.selectedBytes)} (${k.gainSelectionVsNaive}x moins) | ${human(k.selectedBytes)} | **1x** |`,
    '',
    '| Grandeur mesurée sur le SDK | Valeur |',
    '| :--- | :--- |',
    `| Historique gardé en clair dans un tableau (tas JS) | ${human(m.plainHistoryHeapBytes)} |`,
    `| Même historique dans MARContentStore (en mémoire) | ${human(m.marStoreHeapBytes)} (${m.marStoreOverPlain}x le tableau) |`,
    `| Pointeur vers un état : empreinte SHA-256 en hexadécimal | ${m.pointerHashHeapBytes} o |`,
    `| Pointeur utilisable par restoreTab : checkpoint de tête | ${m.pointerCheckpointHeapBytes} o |`,
    `| Réhydratation complète depuis le disque (lecture + vérification) | ${m.rehydrateFromDiskMs} ms (fichier de ${human(m.stateFileBytes)}) |`,
    `| Vérification de la chaîne (${q.checkpoints} checkpoints) | ${v.chainVerifyMs} ms |`,
    `| Relecture vérifiée de TOUT l'historique | ${v.verifiedFullHistoryMs} ms |`,
    `| Relecture vérifiée de la seule sélection (${v.tailCheckpointsRead} checkpoints) + chaîne | ${v.verifiedTailReadMs} ms (${v.fullOverTail}x plus rapide que tout relire) |`,
    `| Débit SHA-256 | ${v.sha256MBps} Mo/s |`
  ];
  if (v.verifiedTailOverPrefill !== null) {
    rows.push(`| Prefill de la sélection à ${q.prefillTokPerS} tok/s (vitesse fournie) | ${v.prefillMsOfSelection} ms ; la vérification de la sélection en représente ${(v.verifiedTailOverPrefill! * 100).toFixed(3)} % |`);
  }
  return rows.join('\n');
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const r = await measureRatios({
    historyTokens: Number(arg('history-tokens') ?? 100000),
    selectTokens: Number(arg('select-tokens') ?? 4000),
    msgTokens: Number(arg('msg-tokens') ?? 120),
    kvBytesPerToken: Number(arg('kv-bytes-per-token') ?? 2 * 32 * 8 * 128 * 2),
    prefillTokPerS: arg('prefill-tok-per-s') ? Number(arg('prefill-tok-per-s')) : undefined
  });
  console.log(process.argv.includes('--markdown') ? toMarkdown(r) : JSON.stringify(r, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
