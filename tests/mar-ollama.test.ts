import { removeTree } from '../src/portable.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAROllama, MAROllamaError, MARContentStore, MARStorage, selectRecentWithinBudget, decodeMessage, encodeMessage, estimateTokens
} from '../src/index.js';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

type Call = { url: string; body: any };
/** Faux Ollama : renvoie « écho n » et mesure ce qu'on lui a envoyé. */
function fakeOllama(handler?: (n: number) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(init.body as string) });
    const n = calls.length;
    if (handler) return handler(n);
    return new Response(JSON.stringify({ message: { role: 'assistant', content: `écho ${n}` }, prompt_eval_count: 11, eval_count: 3 }), { status: 200 });
  }) as unknown as typeof fetch;
  return { f, calls };
}

test('un tour : requête native conforme, réponse scellée avec les rôles, tokens rapportés', async () => {
  const { f, calls } = fakeOllama();
  const a = new MAROllama({ model: 'm', fetch: f, system: 'Sois bref.', ollamaOptions: { temperature: 0 } });
  const r = await a.chat('t', 'Bonjour');
  assert.equal(calls[0].url, 'http://localhost:11434/api/chat');
  assert.deepEqual(calls[0].body, {
    model: 'm', stream: false, options: { temperature: 0 },
    messages: [{ role: 'system', content: 'Sois bref.' }, { role: 'user', content: 'Bonjour' }]
  });
  assert.equal(r.text, 'écho 1');
  assert.equal(r.promptTokens, 11); assert.equal(r.completionTokens, 3);
  assert.equal(r.checkpoint.depth, 0);
  assert.deepEqual(a.history('t'), [{ role: 'user', content: 'Bonjour' }, { role: 'assistant', content: 'écho 1' }]);
});

test('le contexte du tour suivant vient de l\'historique vérifié, rôles corrects, message système non scellé', async () => {
  const { f, calls } = fakeOllama();
  const a = new MAROllama({ model: 'm', fetch: f, system: 'S' });
  await a.chat('t', 'un');
  const r2 = await a.chat('t', 'deux');
  assert.deepEqual(calls[1].body.messages.map((m: any) => [m.role, m.content]), [['system', 'S'], ['user', 'un'], ['assistant', 'écho 1'], ['user', 'deux']]);
  assert.equal(r2.checkpoint.depth, 1);
  assert.equal(r2.totalMessages, 2);
  assert.equal(a.history('t').some((m) => m.content === 'S'), false);
});

test('budget : les derniers messages qui tiennent, le plus récent toujours gardé', () => {
  const h = ['a', 'b', 'c'].map((x, i) => ({ role: (i % 2 ? 'assistant' : 'user') as 'user' | 'assistant', content: x.repeat(400) }));
  assert.equal(estimateTokens(h[0].content), 100);
  assert.deepEqual(selectRecentWithinBudget(h, 150), [h[2]]);
  assert.deepEqual(selectRecentWithinBudget(h, 250), [h[1], h[2]]);
  assert.deepEqual(selectRecentWithinBudget(h, 1), [h[2]]);
});

test('budget appliqué à l\'appel, et `select` personnalisable', async () => {
  const { f, calls } = fakeOllama();
  const a = new MAROllama({ model: 'm', fetch: f, budgetTokens: 5 });
  await a.chat('t', 'x'.repeat(200));
  await a.chat('t', 'y');
  assert.equal(calls[1].body.messages.length, 2); // réponse précédente (courte) + nouvelle question ; la longue question est écartée
  const b = new MAROllama({ model: 'm', fetch: fakeOllama().f, select: () => [] });
  await b.chat('t', 'un'); await b.chat('t', 'deux');
});

test('échec d\'Ollama (HTTP, réseau, JSON, forme) : rien n\'est scellé et le tour suivant fonctionne', async () => {
  const modes = [
    () => new Response('boom', { status: 500 }),
    () => { throw new TypeError('fetch failed'); },
    () => new Response('pas du json', { status: 200 }),
    () => new Response(JSON.stringify({ message: {} }), { status: 200 })
  ];
  for (const [i, mode] of modes.entries()) {
    let first = true;
    const { f } = fakeOllama((n) => (first ? ((first = false), mode()) : new Response(JSON.stringify({ message: { content: 'ok' } }), { status: 200 })));
    const a = new MAROllama({ model: 'm', fetch: f });
    await assert.rejects(a.chat('t', 'perdu'), MAROllamaError, `mode ${i}`);
    assert.deepEqual(a.history('t'), [], `mode ${i} : historique non vide après échec`);
    const ok = await a.chat('t', 'reprise');
    assert.equal(ok.checkpoint.depth, 0, `mode ${i}`);
    assert.deepEqual(a.history('t').map((m) => m.content), ['reprise', 'ok']);
  }
});

test('échec au scellement : aucun message en attente, la tête est inchangée, le tour suivant fonctionne', async () => {
  class FlakyStore extends MARContentStore {
    fail = false;
    constructor() {
      super();
      const real = this.onSeal;
      (this as any).onSeal = (cp: any, m: any) => { if (this.fail) throw new Error('disque plein'); real(cp, m); };
    }
  }
  const store = new FlakyStore();
  const a = new MAROllama({ model: 'm', fetch: fakeOllama().f, store });
  await a.chat('t', 'un');
  const headBefore = a.agent.getHead('t')!.hash;
  store.fail = true;
  await assert.rejects(a.chat('t', 'deux'), /disque plein/);
  assert.equal(a.agent.getHead('t')!.hash, headBefore);
  store.fail = false;
  const r = await a.chat('t', 'trois');
  assert.equal(r.checkpoint.depth, 1);
  const contents = a.history('t').map((m) => m.content);
  assert.equal(contents[0], 'un');
  assert.equal(contents[2], 'trois'); // la question « deux » de l'essai échoué n'est pas dans la mémoire
  assert.equal(a.history('t').length, 4);
});

test('reprise après redémarrage via MARStorage : historique relu, rôles et chaîne vérifiés', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-oll-'));
  const storage = new MARStorage(path.join(dir, 's.json'));
  const a = new MAROllama({ model: 'm', fetch: fakeOllama().f });
  await a.chat('t', 'avant'); await storage.save(a.store.exportState());

  const store = new MARContentStore(); store.importState((await storage.load())!);
  const { f, calls } = fakeOllama();
  const b = new MAROllama({ model: 'm', fetch: f, store });
  const r = await b.chat('t', 'après');
  assert.equal(r.checkpoint.depth, 1);
  assert.deepEqual(calls[0].body.messages.map((m: any) => m.content), ['avant', 'écho 1', 'après']);
  removeTree(dir);
});

test('altération d\'un message ou de son rôle : détectée avant tout appel au moteur', async () => {
  const a = new MAROllama({ model: 'm', fetch: fakeOllama().f });
  await a.chat('t', 'secret');
  const state = a.store.exportState();
  const hash = Object.keys(state.patches)[0];
  state.patches[hash][0] = encodeMessage({ role: 'assistant', content: 'secret' }); // même texte, rôle changé
  const evil = new MARContentStore();
  assert.throws(() => evil.importState(state), /altéré/);
  // et un store sain mais contenant des messages qui ne viennent pas de l'adaptateur est refusé au décodage
  assert.throws(() => decodeMessage('texte brut'), MAROllamaError);
  assert.throws(() => decodeMessage(JSON.stringify({ role: 'system', content: 'x' })), MAROllamaError);
  assert.throws(() => decodeMessage(JSON.stringify({ role: 'user' })), MAROllamaError);
});

test('surrogate isolé dans une réponse du modèle : scellé sans erreur et restitué à l\'identique', async () => {
  const { f } = fakeOllama(() => new Response('{"message":{"content":"a\\ud800b"}}', { status: 200 }));
  const a = new MAROllama({ model: 'm', fetch: f });
  const r = await a.chat('t', 'x');
  assert.equal(r.text, 'a\ud800b');
  assert.equal(a.history('t')[1].content, 'a\ud800b');
});

test('un seul tour à la fois par onglet ; paramètres invalides refusés', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { f } = fakeOllama(async () => { await gate; return new Response(JSON.stringify({ message: { content: 'ok' } }), { status: 200 }); });
  const a = new MAROllama({ model: 'm', fetch: f });
  const first = a.chat('t', 'un');
  await assert.rejects(a.chat('t', 'deux'), /déjà en cours/);
  const other = a.chat('autre', 'parallèle'); // un autre onglet n'est pas bloqué par le premier
  release(); await first; await other;
  assert.throws(() => new MAROllama({ model: '' }), MAROllamaError);
  assert.throws(() => new MAROllama({ model: 'm', budgetTokens: 0 }), MAROllamaError);
  await assert.rejects(a.chat('t', ''), MAROllamaError);
});
