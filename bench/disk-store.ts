/**
 * Empreinte mémoire du store disque : combien de RAM pour un historique de N messages ?
 *   npm run bench:disk -- --messages 100000
 * Mesure : tas JavaScript retenu par un store rouvert sur un historique de N messages, après ramasse-miettes, puis après
 * une vérification de chaîne et une relecture de la queue. Le dossier est un dossier temporaire supprimé à la fin.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as v8 from 'node:v8';
import * as vm from 'node:vm';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { MARAgent, MARDiskStore } from '../src/index.js';

v8.setFlagsFromString('--expose_gc');
const gc = vm.runInNewContext('gc') as () => void;
const heap = () => { gc(); gc(); return process.memoryUsage().heapUsed; };

export async function measureDiskStore(messages: number, msgBytes = 480) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mar-disk-bench-'));
  try {
    const turns = Math.floor(messages / 2);
    const body = 'x'.repeat(Math.max(0, msgBytes - 12));
    let t0 = performance.now();
    {
      const store = new MARDiskStore({ dir, durable: false });
      const agent = new MARAgent({ onSeal: store.onSeal });
      for (let i = 0; i < turns; i++) {
        agent.addMessage('t', `${i} a ${body}`);
        agent.addMessage('t', `${i} b ${body}`);
        agent.createMemoryCheckpoint('t', `tour ${i}`);
      }
    }
    const writeMs = performance.now() - t0;
    const du = (sub: string) => fs.readdirSync(path.join(dir, sub)).reduce((n, d) => n + fs.readdirSync(path.join(dir, sub, d)).reduce((m, f) => m + fs.statSync(path.join(dir, sub, d, f)).size, 0), 0);
    const diskBytes = du('checkpoints') + du('content');

    const before = heap();
    t0 = performance.now();
    const store = new MARDiskStore({ dir });
    const openMs = performance.now() - t0;
    const afterOpen = heap();
    t0 = performance.now();
    const head = store.verifiedHead('t')!;
    const firstVerifyMs = performance.now() - t0;
    t0 = performance.now();
    store.verifiedHead('t');
    const nextVerifyMs = performance.now() - t0;
    t0 = performance.now();
    const tail = store.contentOf(head.hash)!;
    const tailMs = performance.now() - t0;
    const afterWork = heap();
    t0 = performance.now();
    const all = store.fullHistory('t').length;
    const fullMs = performance.now() - t0;
    const afterFull = heap();
    return {
      messages: turns * 2, checkpoints: turns, tailMessages: tail.length, fullHistoryMessages: all, diskBytes,
      ramAfterOpenBytes: afterOpen - before, ramAfterVerifyAndTailBytes: afterWork - before, ramAfterFullHistoryBytes: afterFull - before,
      ms: { write: +writeMs.toFixed(0), open: +openMs.toFixed(1), firstVerify: +firstVerifyMs.toFixed(0), nextVerify: +nextVerifyMs.toFixed(3), tailRead: +tailMs.toFixed(2), fullHistory: +fullMs.toFixed(0) },
      stats: store.stats()
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  const i = process.argv.indexOf('--messages');
  const r = await measureDiskStore(i >= 0 ? Number(process.argv[i + 1]) : 100000);
  console.log(JSON.stringify(r, null, 2));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
