// Mémoire de PNJ avec MAR : un PNJ = une session (une chaîne scellée), un état scellé à chaque interaction,
// un PNJ « dormant » = un simple pointeur (sa tête de chaîne), réveillé et vérifié à la demande.
// C'est le JEU qui choisit quel PNJ et quelle scène ; MAR scelle, chaîne et restitue. Aucun moteur d'inférence requis.
//
// Lancer :  npx tsx examples/game-npc.ts --fake            démonstration (modèle et moteur KV factices)
//           npx tsx examples/game-npc.ts --bench 10000 [--depth 20]   mesure : mémoire des PNJ actifs/dormants et temps de réveil
import * as crypto from 'node:crypto';
import { MARAgent, MARContentStore, marKvCapture, marKvResume, marKvSourceOf, marVerifyAll, type MARKVEngine, type MARKVState } from '../src/index.js';

const args = process.argv.slice(2);
const benchIx = args.indexOf('--bench');

/** Modèle factice : répond en fonction de ce que le PNJ a en mémoire (le jeu injecte la sélection). */
const fakeNpcModel = (name: string, memory: readonly string[], line: string): string =>
  `${name} (${memory.length} souvenirs) : « ${line.includes('?') ? 'Je me souviens de ' + (memory.at(-2) ?? 'rien') : "Je m'en souviendrai."} »`;

/** Moteur KV factice : l'« état » est un condensé de la scène lue. Un vrai moteur : MARLlamaCpp (README, « Cache KV »). */
class FakeSceneEngine implements MARKVEngine {
  readonly engine = 'fake'; loaded = 0;
  constructor(private readonly weights = crypto.createHash('sha256').update('gguf-demo').digest('hex')) {}
  engineVersion() { return 'demo-1'; }
  modelInfo() { return { weightsSha256: this.weights, chatTemplate: '{{ messages }}', prefix: 'Tu es un PNJ.' }; }
  async prefill(s: Parameters<MARKVEngine['prefill']>[0]): Promise<MARKVState> {
    const t = s.kind === 'text' ? Buffer.from(s.text) : Buffer.from(s.data);
    return { engine: 'fake', engineVersion: 'demo-1', tokens: Math.ceil(t.length / 4), blob: crypto.createHash('sha512').update(t).digest() };
  }
  async loadState() { this.loaded++; }
  runtimeConfig() { return { contextLength: 2048, ropeScaling: 'none', loras: [], kvFormat: 'f16/f16', options: {} }; }
  async resetState() { /* rien à effacer : le moteur factice ne garde aucun état */ }
}

/** Le « monde » : un store, un agent, et les PNJ endormis (nom → tête de chaîne). */
class World {
  readonly store = new MARContentStore();
  readonly agent = new MARAgent({ onSeal: this.store.onSeal });
  private readonly asleep = new Map<string, ReturnType<MARAgent['closeTab']>>();
  /** Un tour d'interaction : le jeu a déjà choisi le PNJ (et la scène) ; MAR scelle la question et la réponse. */
  talk(npc: string, line: string): string {
    this.wake(npc);
    const memory = this.store.fullHistory(npc).map((m) => (JSON.parse(m) as { content: string }).content);
    const answer = fakeNpcModel(npc, memory, line);
    this.agent.addMessage(npc, JSON.stringify({ role: 'user', content: line }));
    this.agent.addMessage(npc, JSON.stringify({ role: 'assistant', content: answer }));
    this.agent.createMemoryCheckpoint(npc, 'interaction');
    return answer;
  }
  /** Endort le PNJ : il ne reste en RAM d'agent qu'un pointeur vers sa tête. */
  sleep(npc: string): void { const head = this.agent.closeTab(npc); if (head) this.asleep.set(npc, head); }
  /** Réveille : restaure l'onglet en vérifiant TOUTE la chaîne de ce PNJ (une mémoire altérée ne se réveille pas). */
  wake(npc: string): void {
    const head = this.asleep.get(npc) ?? this.store.headOf(npc);
    if (head && !this.agent.getHead(npc)) this.agent.restoreTab(npc, head, this.store.lookup);
    this.asleep.delete(npc);
  }
  get dormant(): number { return this.asleep.size; }
}

if (benchIx >= 0) {
  const n = Number(args[benchIx + 1] ?? 10000);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error('--bench attend un nombre de PNJ (entier ≥ 1)');
  const gc = (globalThis as { gc?: () => void }).gc;
  const heap = (): number => { gc?.(); return process.memoryUsage().heapUsed; };
  const depthIx = args.indexOf('--depth');
  const depth = depthIx >= 0 ? Number(args[depthIx + 1]) : 1;
  if (!Number.isSafeInteger(depth) || depth < 1) throw new Error('--depth attend un entier ≥ 1 (échanges par PNJ)');
  const w = new World(); const h0 = heap();
  for (let i = 0; i < n; i++) for (let d = 0; d < depth; d++) w.talk(`pnj-${i}`, 'Bonjour');
  const hActive = heap();
  for (let i = 0; i < n; i++) w.sleep(`pnj-${i}`);
  const hAsleep = heap();
  const t0 = process.hrtime.bigint(); const k = Math.min(n, 200);
  for (let i = 0; i < k; i++) w.wake(`pnj-${Math.floor((i * 7919) % n)}`);
  const wakeMs = Number(process.hrtime.bigint() - t0) / 1e6 / k;
  const mb = (b: number) => (b / 1024 / 1024).toFixed(1);
  console.log(`${n} PNJ, ${depth} échange(s) chacun, store EN RAM (cas le plus défavorable : le contenu scellé reste en mémoire)`);
  console.log(`  actifs   : ${mb(hActive - h0)} Mo  (${((hActive - h0) / n).toFixed(0)} octets/PNJ)`);
  console.log(`  dormants : ${mb(hAsleep - h0)} Mo  (${((hAsleep - h0) / n).toFixed(0)} octets/PNJ) — le contenu scellé reste dans le store ; avec MARDiskStore il va sur disque`);
  console.log(`  réveil   : ${wakeMs.toFixed(3)} ms par PNJ (moyenne sur ${k}, chaîne vérifiée)${gc ? '' : '\n  (lancez node --expose-gc pour des mesures de tas plus stables)'}`);
  process.exit(0);
}

// --- démonstration ---
const w = new World();
console.log(w.talk('forgeron', 'Bonjour, je suis le voyageur.'));
console.log(w.talk('marchande', "J'ai vu un dragon près du pont."));
w.sleep('forgeron'); w.sleep('marchande');
console.log(`PNJ endormis : ${w.dormant} (RAM d'agent : ${w.agent.openTabCount()} onglets ouverts)`);
console.log(w.talk('forgeron', 'Tu te souviens de moi ?'));
console.log('Intégrité de tout le monde :', marVerifyAll(w.store, { deep: true }).every((r) => r.ok) ? 'vérifiée' : 'ÉCHEC');

// Avec cache KV (Chantier 1) : le PNJ « a vu » la scène, pas seulement entendu parler d'elle.
// La scène est scellée comme texte ; si le même modèle revient, son prefill est évité. Sinon : recalcul depuis la scène scellée, sans perte.
const scene = 'Scène : une place de marché au crépuscule, un dragon survole le pont.';
const engine = new FakeSceneEngine();
const { bytes } = await marKvCapture(engine, { kind: 'text', text: scene });
const r = await marKvResume(engine, bytes, marKvSourceOf({ kind: 'text', text: scene }));
console.log(`Scène (KV) : ${r.used ? `injectée, prefill de ${r.tokensSkipped} tokens évité` : 'ignorée : ' + r.reason}`);
const other = await marKvResume(new FakeSceneEngine(crypto.createHash('sha256').update('autre-modele').digest('hex')), bytes, marKvSourceOf({ kind: 'text', text: scene }));
console.log(`Autre modèle : ${other.used ? 'injectée' : 'ignorée (' + other.reason!.split(' : ')[0] + '), la scène scellée est relue normalement'}`);
