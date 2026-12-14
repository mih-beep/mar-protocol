import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAROllama, MAROllamaError, MARContentStore, checkWindowSize, assertWindowSize, verifyContextTokens, sealedItems, recentSealed, MARRagError, type ContextToken, type MAR_RAG_Interface } from '../src/index.js';
import { ExampleKeywordRag } from '../plugins/example-rag.js';

type Msg = { role: string; content: string };
function fakeFetch(sent: { messages: Msg[]; options: Record<string, unknown> }[]): typeof fetch {
  return (async (_u: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    sent.push({ messages: body.messages, options: body.options });
    return new Response(JSON.stringify({ message: { role: 'assistant', content: `réponse ${sent.length}` }, prompt_eval_count: 1, eval_count: 1 }), { status: 200 });
  }) as typeof fetch;
}
const GiB = 2 ** 30;

async function seeded(extra: Partial<ConstructorParameters<typeof MAROllama>[0]> = {}) {
  const sent: { messages: Msg[]; options: Record<string, unknown> }[] = [];
  const store = new MARContentStore();
  const base = new MAROllama({ model: 'm', store, fetch: fakeFetch(sent) });
  await base.chat('t', 'Mon code de coffre est 4242');
  await base.chat('t', 'Parlons de cuisine italienne');
  await base.chat('t', 'Et des pâtes fraîches');
  await base.chat('t', 'Quel temps fait-il ?');
  sent.length = 0;
  return { store, sent, make: (o: Partial<ConstructorParameters<typeof MAROllama>[0]> = {}) => new MAROllama({ model: 'm', store, fetch: fakeFetch(sent), ...extra, ...o }) };
}

test('RAG : un vieux passage hors des derniers messages remonte, vérifié, et la fenêtre est respectée', async () => {
  const { sent, make } = await seeded();
  const turn = await make({ rag: new ExampleKeywordRag(), recentMessages: 2, windowSize: 4000, onWarning: () => {} }).chat('t', 'rappelle mon code de coffre');
  const ctx = sent[0].messages.map((m) => m.content);
  assert.ok(ctx.includes('Mon code de coffre est 4242'), 'le passage pertinent, très ancien, est envoyé');
  assert.equal(turn.rag?.rejected.length, 0);
  assert.ok((turn.rag?.verified ?? 0) >= 1);
  assert.equal(ctx[ctx.length - 1], 'rappelle mon code de coffre');
});

test('RAG : un passage altéré, inventé ou sans référence est écarté ; sans référence accepté seulement sur demande', async () => {
  const { store, sent, make } = await seeded();
  const real = sealedItems(store, 't')[0];
  const bad: MAR_RAG_Interface = {
    async search() {
      return [
        { text: 'Mon code de coffre est 9999', role: 'user', ref: real.ref },            // texte différent du scellé
        { text: 'passage inventé', role: 'user', ref: { checkpointHash: 'f'.repeat(64), index: 0 } }, // checkpoint inconnu
        { text: 'passage hors lot', role: 'user', ref: { ...real.ref, index: 99 } },
        { text: 'sans preuve' },                                                         // pas de référence
        { text: real.text, role: 'user', ref: real.ref }                                  // le bon
      ];
    }
  };
  const t1 = await make({ rag: bad, onWarning: () => {} }).chat('t', 'question');
  assert.equal(t1.rag?.returned, 5);
  assert.equal(t1.rag?.rejected.length, 4);
  const ctx1 = sent[sent.length - 1].messages.map((m) => m.content);
  for (const forbidden of ['Mon code de coffre est 9999', 'passage inventé', 'passage hors lot', 'sans preuve']) assert.ok(!ctx1.includes(forbidden), forbidden);
  assert.ok(ctx1.includes(real.text));

  const t2 = await make({ rag: bad, allowUnverifiedRag: true, onWarning: () => {} }).chat('t', 'autre question');
  assert.equal(t2.rag?.unverified, 1);
  assert.ok(sent[sent.length - 1].messages.some((m) => m.content === 'sans preuve'));
});

test('RAG : le contenu scellé altéré dans le store est détecté (lot rejeté)', async () => {
  const { store } = await seeded();
  const real = sealedItems(store, 't')[0];
  const tampered = store as unknown as { sealed: Map<string, string[]> };
  tampered.sealed.set(real.ref.checkpointHash, [JSON.stringify({ role: 'user', content: 'Mon code de coffre est 0000' }), 'x']);
  const res = verifyContextTokens(store, [{ text: 'Mon code de coffre est 0000', role: 'user', ref: real.ref }]);
  assert.equal(res.accepted.length, 0);
  assert.match(res.rejected[0].reason, /altéré/);
});

test('RAG : budget respecté, doublons avec les derniers messages évités, RAG défaillant ne scelle rien', async () => {
  const { store, sent, make } = await seeded();
  const all = sealedItems(store, 't');
  const greedy: MAR_RAG_Interface = { async search() { return all.map((i) => ({ text: i.text, role: i.role, ref: i.ref })); } };
  const turn = await make({ rag: greedy, windowSize: 256, recentMessages: 2, onWarning: () => {} }).chat('t', 'q');
  const sentTokens = sent[0].messages.reduce((n, m) => n + Math.ceil(Buffer.byteLength(m.content) / 4), 0);
  assert.ok(sentTokens <= 256, `fenêtre 256 dépassée : ${sentTokens}`);
  const lastTwo = recentSealed(store, 't', 2).map((i) => i.text);
  const occurrences = sent[0].messages.filter((m) => m.content === lastTwo[0]).length;
  assert.equal(occurrences, 1, 'un dernier message déjà gardé n\'est pas renvoyé une seconde fois par le RAG');
  assert.ok(turn.rag!.budgetTokens < 256);

  const before = store.headOf('t')!.hash;
  const boom: MAR_RAG_Interface = { async search() { throw new Error('index indisponible'); } };
  await assert.rejects(make({ rag: boom, onWarning: () => {} }).chat('t', 'q2'), MAROllamaError);
  assert.equal(store.headOf('t')!.hash, before, 'rien n\'est scellé si le RAG échoue');
});

test('RAG : sans RAG branché, le comportement par défaut (derniers messages) est inchangé', async () => {
  const { sent, make } = await seeded();
  const t = await make({ windowSize: 4000, onWarning: () => {} }).chat('t', 'suite');
  assert.equal(t.rag, undefined);
  assert.equal(sent[0].messages.length, 9); // 8 messages d'historique + la question
  assert.equal(t.totalMessages, 8);
});

test('curseur : windowSize validé, num_ctx transmis, avertissement de saturation mémoire', async () => {
  assert.throws(() => assertWindowSize(100), MARRagError);
  assert.throws(() => assertWindowSize(4000.5), MARRagError);
  assert.throws(() => assertWindowSize('4000'), MARRagError);
  assert.doesNotThrow(() => assertWindowSize(4000));

  // cas de la consigne : 100 000 tokens sur 8 Go
  const big = checkWindowSize(100_000, { totalRamBytes: 8 * GiB, freeRamBytes: 4 * GiB });
  assert.equal(big.ok, false); assert.match(big.warnings[0], /saturer/); assert.match(big.warnings[0], /estimation/);
  assert.equal(checkWindowSize(4000, { totalRamBytes: 8 * GiB, freeRamBytes: 6 * GiB }).ok, true);
  assert.equal(checkWindowSize(100_000, { totalRamBytes: 64 * GiB, freeRamBytes: 60 * GiB, kvBytesPerToken: 1024 }).ok, true); // KV cache connu : pas d'alerte
  assert.match(checkWindowSize(30_000, { totalRamBytes: 8 * GiB, freeRamBytes: 2 * GiB }).warnings[0], /risque/);

  const warned: string[] = [];
  const sent: { messages: Msg[]; options: Record<string, unknown> }[] = [];
  const a = new MAROllama({ model: 'm', windowSize: 100_000, hardware: { totalRamBytes: 8 * GiB, freeRamBytes: 4 * GiB }, onWarning: (m) => warned.push(m), fetch: fakeFetch(sent) });
  assert.equal(warned.length, 1);
  await a.chat('t', 'bonjour');
  assert.equal(sent[0].options.num_ctx, 101_024); // fenêtre + marge de réponse : sinon Ollama tronquerait en silence
  // num_ctx fixé par l'utilisateur : respecté ; sans windowSize explicite : aucune option ajoutée (comportement historique)
  const b = new MAROllama({ model: 'm', windowSize: 4000, ollamaOptions: { num_ctx: 8192 }, onWarning: () => {}, fetch: fakeFetch(sent) });
  await b.chat('t', 'x'); assert.equal(sent[1].options.num_ctx, 8192);
  const c = new MAROllama({ model: 'm', fetch: fakeFetch(sent) });
  await c.chat('t', 'x'); assert.deepEqual(sent[2].options, {});
  assert.equal(c.windowSize, 4000); // défaut
  assert.throws(() => new MAROllama({ model: 'm', windowSize: 100 }), MAROllamaError);
  assert.throws(() => new MAROllama({ model: 'm', windowSize: 4000, budgetTokens: 2000 }), MAROllamaError);
});
