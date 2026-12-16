import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as net from 'node:net';
import { MARContentStore, MARDiskStore, MAROpenAIProxy, marVerifyAll, sealedItems, type MARStore, type MAR_RAG_Interface, type ContextToken, type MAROpenAIProxyOptions } from '../src/index.js';

// ::1 peut être absent (bac à sable sans IPv6, `EAFNOSUPPORT`) : le seul test qui en dépend est alors sauté, pas en échec.
const IPV6_LOOPBACK: boolean = await new Promise<boolean>((resolve) => {
  const probe = net.createServer();
  probe.once('error', () => resolve(false));
  probe.listen(0, '::1', () => probe.close(() => resolve(true)));
});

// --- faux amont OpenAI (vrai serveur HTTP : on teste les octets, pas des mocks) ---------------------------------------
interface Seen { method: string; url: string; headers: http.IncomingHttpHeaders; raw: string; json?: any }
type Handler = (req: http.IncomingMessage, res: http.ServerResponse, seen: Seen, n: number) => void | Promise<void>;

async function upstream(handler?: Handler) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let json: any; try { json = JSON.parse(raw); } catch { /* corps non JSON */ }
      const s: Seen = { method: req.method!, url: req.url!, headers: req.headers, raw, json };
      seen.push(s);
      void (handler ?? defaultHandler)(req, res, s, seen.length);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  return { seen, url: `http://127.0.0.1:${port}/v1`, close: () => { server.closeAllConnections(); return new Promise<void>((r) => server.close(() => r())); } };
}
const defaultHandler: Handler = (req, res, s, n) => {
  if (req.url?.startsWith('/v1/chat/completions')) {
    res.writeHead(200, { 'content-type': 'application/json', 'x-request-id': `up-${n}`, 'openai-processing-ms': '12' });
    return void res.end(JSON.stringify({ id: `c${n}`, object: 'chat.completion', model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: `réponse ${n}` }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
  }
  if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); return void res.end('{"object":"list","data":[{"id":"m","object":"model"}]}'); }
  res.writeHead(200, { 'content-type': s.headers['content-type'] ?? 'text/plain' });
  res.end(s.raw);
};

async function proxyFor(up: { url: string }, extra: Partial<MAROpenAIProxyOptions> = {}, store: MARStore = new MARContentStore()) {
  const proxy = new MAROpenAIProxy({ store, upstreamUrl: up.url, onWarning: () => {}, ...extra });
  const { url } = await proxy.listen(0);
  return { proxy, store, url, close: () => proxy.close() };
}
const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(url + '/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const chat = (text: string, extra: Record<string, unknown> = {}) => ({ model: 'm', messages: [{ role: 'user', content: text }], ...extra });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mar-proxy-'));

/** Rejoue le comportement d'un client : l'historique complet est renvoyé à chaque tour. */
async function conversation(url: string, texts: string[], headers: Record<string, string> = {}) {
  const history: { role: string; content: string }[] = [];
  const out: Response[] = [];
  for (const t of texts) {
    history.push({ role: 'user', content: t });
    const r = await post(url, { model: 'm', messages: history }, headers);
    const j: any = await r.clone().json();
    history.push({ role: 'assistant', content: j.choices[0].message.content });
    out.push(r);
  }
  return out;
}

// --- cas nominal ------------------------------------------------------------------------------------------------------
test('proxy : réponse relayée, tour scellé, en-têtes de l\'amont conservés, reste du corps intact', async () => {
  const up = await upstream(); const p = await proxyFor(up);
  try {
    const r = await post(p.url, chat('Bonjour', { temperature: 0.2, stream_options: { include_usage: true }, response_format: { type: 'json_object' }, user: 'u1', champ_inconnu: [1, 2] }), { authorization: 'Bearer client-key', 'openai-organization': 'org-1' });
    assert.equal(r.status, 200);
    const j: any = await r.json();
    assert.equal(j.choices[0].message.content, 'réponse 1');
    assert.equal(r.headers.get('x-request-id'), 'up-1');
    assert.equal(r.headers.get('openai-processing-ms'), '12');
    assert.equal(r.headers.get('x-mar-sealed'), 'true');
    assert.match(r.headers.get('x-mar-checkpoint')!, /^[0-9a-f]{64}$/);
    const sent = up.seen[0].json;
    assert.deepEqual({ ...sent, messages: undefined }, { model: 'm', messages: undefined, temperature: 0.2, stream_options: { include_usage: true }, response_format: { type: 'json_object' }, user: 'u1', champ_inconnu: [1, 2] });
    assert.equal(up.seen[0].headers.authorization, 'Bearer client-key');
    assert.equal(up.seen[0].headers['openai-organization'], 'org-1');
    assert.deepEqual(sealedItems(p.store, 'default').map((i) => [i.role, i.text]), [['user', 'Bonjour'], ['assistant', 'réponse 1']]);
  } finally { await p.close(); await up.close(); }
});

test('proxy : la mémoire MAR remplace l\'historique du client, les messages système passent en tête', async () => {
  const up = await upstream(); const p = await proxyFor(up);
  try {
    await post(p.url, chat('Mon code est 4242'));
    // un client « amnésique » (nouvelle conversation, rien d'autre que la question) retrouve la mémoire
    await post(p.url, { model: 'm', messages: [{ role: 'system', content: 'Sois bref.' }, { role: 'user', content: 'Quel code ?' }] });
    assert.deepEqual(up.seen[1].json.messages.map((m: any) => [m.role, m.content]), [['system', 'Sois bref.'], ['user', 'Mon code est 4242'], ['assistant', 'réponse 1'], ['user', 'Quel code ?']]);
    // un client qui renvoie un historique fantaisiste : l'historique du client est ignoré
    await post(p.url, { model: 'm', messages: [{ role: 'user', content: 'faux' }, { role: 'assistant', content: 'faux aussi' }, { role: 'user', content: 'Suite' }] });
    const texts = up.seen[2].json.messages.map((m: any) => m.content);
    assert.ok(!texts.includes('faux') && !texts.includes('faux aussi'));
    assert.equal(texts.at(-1), 'Suite');
  } finally { await p.close(); await up.close(); }
});

test('proxy : la fenêtre borne ce qui part vers l\'amont (windowSize) et x-mar-window la règle par requête', async () => {
  const up = await upstream(); const p = await proxyFor(up, { windowSize: 256 });
  try {
    await conversation(p.url, Array.from({ length: 30 }, (_, i) => `Question numéro ${i} ${'mot '.repeat(20)}`));
    const sentTokens = (s: Seen) => Math.ceil(Buffer.byteLength(s.json.messages.map((m: any) => m.content).join(''), 'utf8') / 4);
    assert.ok(sentTokens(up.seen.at(-1)!) <= 256, `fenêtre dépassée : ${sentTokens(up.seen.at(-1)!)}`);
    await post(p.url, chat('Petite fenêtre'), { 'x-mar-window': '4000' });
    assert.ok(up.seen.at(-1)!.json.messages.length > up.seen.at(-2)!.json.messages.length);
    const bad = await post(p.url, chat('x'), { 'x-mar-window': '12' });
    assert.equal(bad.status, 400);
  } finally { await p.close(); await up.close(); }
});

// --- flux SSE ---------------------------------------------------------------------------------------------------------
const sseHandler = (parts: string[], delay = 0): Handler => async (_req, res) => {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-request-id': 'sse-1' });
  for (const part of parts) { res.write(part); if (delay) await new Promise((r) => setTimeout(r, delay)); }
  res.end();
};
const delta = (c: string, extra = '') => `data: {"id":"c","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":${JSON.stringify(c)}}${extra}}]}\n\n`;
const STREAM = ['data: {"choices":[{"index":0,"delta":{"role":"assistant"}}]}\n\n', delta('Bon'), delta('jour '), delta('à tous'), 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"total_tokens":9}}\n\n', 'data: [DONE]\n\n'];

test('proxy : flux SSE relayé octet pour octet, puis réponse scellée', async () => {
  const up = await upstream(sseHandler(STREAM)); const p = await proxyFor(up);
  try {
    const r = await post(p.url, chat('Salut', { stream: true, stream_options: { include_usage: true } }));
    assert.match(r.headers.get('content-type')!, /text\/event-stream/);
    assert.equal(r.headers.get('x-request-id'), 'sse-1');
    assert.equal(await r.text(), STREAM.join(''));
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(sealedItems(p.store, 'default').map((i) => i.text), ['Salut', 'Bonjour à tous']);
  } finally { await p.close(); await up.close(); }
});

test('proxy : le flux n\'est pas mis en tampon (le premier morceau arrive avant la fin de l\'amont)', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const up = await upstream(async (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(delta('début'));
    await gate; // l'amont n'envoie la suite qu'une fois que le client a reçu le premier morceau
    res.write(delta(' fin')); res.write('data: [DONE]\n\n'); res.end();
  });
  const p = await proxyFor(up);
  try {
    const r = await post(p.url, chat('Test', { stream: true }));
    const reader = r.body!.getReader();
    const first = await Promise.race([reader.read(), new Promise<null>((res) => setTimeout(() => res(null), 3000))]);
    assert.ok(first && !first.done, 'aucun octet reçu avant la fin du flux amont : le proxy bufferise');
    assert.match(new TextDecoder().decode(first.value), /début/);
    release();
    let rest = '';
    for (let c = await reader.read(); !c.done; c = await reader.read()) rest += new TextDecoder().decode(c.value);
    assert.match(rest, /\[DONE\]/);
  } finally { await p.close(); await up.close(); }
});

test('proxy : client parti en cours de flux = rien n\'est scellé', async () => {
  let aborted!: () => void;
  const seenAbort = new Promise<void>((r) => { aborted = r; });
  const up = await upstream(async (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(delta('début'));
    res.on('close', aborted);
  });
  const p = await proxyFor(up);
  try {
    const ac = new AbortController();
    const r = await fetch(p.url + '/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(chat('Coupe', { stream: true })), signal: ac.signal });
    await r.body!.getReader().read();
    ac.abort();
    await Promise.race([seenAbort, new Promise((_, rej) => setTimeout(() => rej(new Error('amont non interrompu')), 3000))]);
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(sealedItems(p.store, 'default'), []);
  } finally { await p.close(); await up.close(); }
});

test('proxy : un client qui se déconnecte juste après [DONE] n\'empêche pas de sceller une réponse complète', async () => {
  const up = await upstream(sseHandler(STREAM));
  const p = await proxyFor(up);
  try {
    const r = await post(p.url, chat('Coupe après la fin', { stream: true }));
    const reader = r.body!.getReader();
    let text = '';
    while (!text.includes('[DONE]')) { const c = await reader.read(); if (c.done) break; text += new TextDecoder().decode(c.value); }
    await reader.cancel(); // comme le SDK OpenAI : il s'arrête à [DONE] et ferme
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(sealedItems(p.store, 'default').map((i) => i.text), ['Coupe après la fin', 'Bonjour à tous']);
  } finally { await p.close(); await up.close(); }
});

// --- outils, multimodal -----------------------------------------------------------------------------------------------
const TOOLS = [{ type: 'function', function: { name: 'meteo', description: 'Météo', parameters: { type: 'object', properties: { ville: { type: 'string' } }, required: ['ville'] }, strict: true } }];

test('proxy : tools et tool_choice passent intacts ; un appel d\'outil n\'est pas scellé, la réponse finale l\'est', async () => {
  const up = await upstream(async (_req, res, _s, n) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    if (n === 1) return void res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'meteo', arguments: '{"ville":"Paris"}' } }] }, finish_reason: 'tool_calls' }] }));
    res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'Il fait beau à Paris.' }, finish_reason: 'stop' }] }));
  });
  const p = await proxyFor(up);
  try {
    const toolChoice = { type: 'function', function: { name: 'meteo' } };
    const r1 = await post(p.url, chat('Quel temps à Paris ?', { tools: TOOLS, tool_choice: toolChoice, parallel_tool_calls: false }));
    assert.equal(r1.headers.get('x-mar-sealed'), 'false');
    assert.deepEqual(up.seen[0].json.tools, TOOLS);
    assert.deepEqual(up.seen[0].json.tool_choice, toolChoice);
    assert.equal(up.seen[0].json.parallel_tool_calls, false);
    assert.deepEqual(sealedItems(p.store, 'default'), []);
    // suite de la boucle d'outils : le tour courant (question, appel, résultat) est transmis tel quel
    const tail = [
      { role: 'user', content: 'Quel temps à Paris ?' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'meteo', arguments: '{"ville":"Paris"}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: '{"temp":21}' }
    ];
    const r2 = await post(p.url, { model: 'm', tools: TOOLS, messages: tail });
    assert.equal(r2.headers.get('x-mar-sealed'), 'true');
    assert.deepEqual(up.seen[1].json.messages.slice(-3), tail);
    assert.deepEqual(up.seen[1].json.tools, TOOLS);
    assert.deepEqual(sealedItems(p.store, 'default').map((i) => i.text), ['Quel temps à Paris ?', 'Il fait beau à Paris.']);
  } finally { await p.close(); await up.close(); }
});

test('proxy : flux avec appel d\'outil relayé intact et non scellé', async () => {
  const parts = ['data: {"choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"meteo","arguments":""}}]}}]}\n\n',
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"ville\\":\\"Rome\\"}"}}]}}]}\n\n',
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n', 'data: [DONE]\n\n'];
  const up = await upstream(sseHandler(parts)); const p = await proxyFor(up);
  try {
    const r = await post(p.url, chat('Rome ?', { stream: true, tools: TOOLS }));
    assert.equal(await r.text(), parts.join(''));
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(sealedItems(p.store, 'default'), []);
  } finally { await p.close(); await up.close(); }
});

test('proxy : image dans le tour courant transmise intacte ; le texte est scellé avec la mention de la pièce jointe', async () => {
  const up = await upstream(); const p = await proxyFor(up);
  try {
    const content = [{ type: 'text', text: 'Que vois-tu ?' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=', detail: 'low' } }, { type: 'input_audio', input_audio: { data: 'AAAA', format: 'wav' } }];
    const r = await post(p.url, { model: 'm', messages: [{ role: 'user', content }] });
    assert.equal(r.status, 200);
    assert.deepEqual(up.seen[0].json.messages.at(-1).content, content);
    const [u] = sealedItems(p.store, 'default');
    assert.match(u.text, /^Que vois-tu \?\n\[pièce jointe non mémorisée : image_url, input_audio\]$/);
  } finally { await p.close(); await up.close(); }
});

test('proxy : historique contenant une image ou des outils → transmis tel quel, sans mémoire, jamais filtré', async () => {
  const up = await upstream(); const p = await proxyFor(up);
  try {
    const body = { model: 'm', messages: [
      { role: 'user', content: [{ type: 'text', text: 'Regarde' }, { type: 'image_url', image_url: { url: 'https://x/y.png' } }] },
      { role: 'assistant', content: 'Un chat.' },
      { role: 'user', content: 'De quelle couleur ?' }] };
    const r = await post(p.url, body);
    assert.match(r.headers.get('x-mar-passthrough')!, /historique/);
    assert.deepEqual(up.seen[0].json, body);
    assert.deepEqual(sealedItems(p.store, 'default'), []);
    // choix inverse : garder la mémoire et laisser de côté ce qui n'est pas du texte
    const p2 = await proxyFor(up, { nonTextHistory: 'drop' });
    const r2 = await post(p2.url, body);
    assert.equal(r2.headers.get('x-mar-passthrough'), null);
    assert.equal(r2.headers.get('x-mar-sealed'), 'true');
    await p2.close();
  } finally { await p.close(); await up.close(); }
});

test('proxy : n > 1 et requête sans message utilisateur → transmis intacts', async () => {
  const up = await upstream(); const p = await proxyFor(up);
  try {
    const b1 = chat('x', { n: 2 });
    assert.match((await post(p.url, b1)).headers.get('x-mar-passthrough')!, /n > 1/);
    assert.deepEqual(up.seen[0].json, b1);
    const b2 = { model: 'm', messages: [{ role: 'system', content: 's' }] };
    assert.match((await post(p.url, b2)).headers.get('x-mar-passthrough')!, /aucun message utilisateur/);
    assert.deepEqual(up.seen[1].json, b2);
  } finally { await p.close(); await up.close(); }
});

// --- cache de préfixe -------------------------------------------------------------------------------------------------
test('cache de préfixe : le début de la requête est identique d\'un tour à l\'autre (fenêtre non saturée)', async () => {
  const stables: number[] = [];
  const up = await upstream();
  const p = await proxyFor(up, { windowSize: 100_000, onEvent: (e) => { if (e.type === 'turn') stables.push(e.stableMessages ?? 0); } });
  try {
    await conversation(p.url, Array.from({ length: 20 }, (_, i) => `Question ${i}`), { 'x-mar-session': 'long' });
    const reqs = up.seen.map((s) => s.json.messages as { role: string; content: string }[]);
    let growths = 0;
    for (let t = 1; t < reqs.length; t++) {
      assert.deepEqual(reqs[t].slice(0, stables[t - 1]), reqs[t - 1].slice(0, stables[t - 1]), `le préfixe du tour ${t - 1} n'est plus le début du tour ${t}`);
      if (stables[t] !== stables[t - 1]) growths++;
    }
    assert.ok(growths <= 6, `le préfixe doit grandir par blocs (${growths} changements sur 19 tours)`);
    assert.ok(stables.at(-1)! >= 24, `préfixe final : ${stables.at(-1)}`);
  } finally { await p.close(); await up.close(); }
});

test('cache de préfixe : sans stablePrefix la fenêtre glisse à chaque tour (le début change) ; avec, il reste', async () => {
  const run = async (promptCache: boolean) => {
    const up = await upstream(); const stables: number[] = [];
    const p = await proxyFor(up, { windowSize: 400, promptCache, onEvent: (e) => { if (e.type === 'turn') stables.push(e.stableMessages ?? 0); } });
    await conversation(p.url, Array.from({ length: 40 }, (_, i) => `Question ${i} ${'texte '.repeat(8)}`));
    const heads = up.seen.slice(-12).map((s) => JSON.stringify(s.json.messages[0]));
    await p.close(); await up.close();
    return { distinctFirst: new Set(heads).size, stables };
  };
  const sliding = await run(false);
  const stable = await run(true);
  assert.ok(sliding.distinctFirst >= 8, `fenêtre glissante : le premier message devrait changer presque à chaque tour (${sliding.distinctFirst})`);
  assert.ok(stable.distinctFirst <= 5, `préfixe stable : le premier message ne change que par blocs (${stable.distinctFirst})`);
});

class StubRag implements MAR_RAG_Interface {
  public calls: string[] = [];
  async search(query: string, maxTokens: number, ctx?: { tabId: string; store: MARStore; tabs: string[] }): Promise<ContextToken[]> {
    this.calls.push(query);
    const words = query.toLowerCase().split(/\W+/).filter((w) => w.length > 3);
    const out: ContextToken[] = [];
    for (const tab of ctx!.tabs) for (const it of sealedItems(ctx!.store, tab)) {
      if (words.some((w) => it.text.toLowerCase().includes(w))) out.push({ text: it.text, role: it.role, ref: it.ref });
    }
    void maxTokens;
    return out;
  }
}

test('cache de préfixe + RAG : les passages du RAG viennent après le préfixe et ne le modifient jamais ; cache_control sur son dernier message', async () => {
  const up = await upstream(); const events: { stable: number; ctx: number }[] = [];
  const p = await proxyFor(up, { windowSize: 100_000, rag: new StubRag(), cacheControl: true, recentMessages: 2, onEvent: (e) => { if (e.type === 'turn') events.push({ stable: e.stableMessages ?? 0, ctx: e.contextMessages ?? 0 }); } });
  try {
    await conversation(p.url, ['Le code du coffre est 4242', ...Array.from({ length: 14 }, (_, i) => `Bavardage ${i}`), 'Rappelle le code du coffre ?']);
    const last = up.seen.at(-1)!.json.messages as any[];
    const { stable } = events.at(-1)!;
    assert.ok(stable >= 8, `préfixe attendu (${stable})`);
    const mark = last[stable - 1];
    assert.deepEqual(mark.content.at(-1).cache_control, { type: 'ephemeral' });
    assert.equal(mark.content.length, 1);
    assert.ok(last.slice(0, stable - 1).every((m) => typeof m.content === 'string'), 'seul le dernier message du préfixe porte cache_control');
    assert.ok(last.slice(stable).every((m) => typeof m.content === 'string' || m === last.at(-1)));
    // la requête précédente, sauf son dernier message marqué, est un début de la suivante
    const prev = up.seen.at(-2)!.json.messages as any[];
    const prevStable = events.at(-2)!.stable;
    assert.deepEqual(last.slice(0, prevStable - 1), prev.slice(0, prevStable - 1));
  } finally { await p.close(); await up.close(); }
});

test('cache de préfixe : sans cacheControl, aucun champ cache_control n\'est ajouté (OpenAI ne l\'attend pas)', async () => {
  const up = await upstream(); const p = await proxyFor(up, { windowSize: 100_000 });
  try {
    await conversation(p.url, Array.from({ length: 12 }, (_, i) => `Q${i}`));
    assert.ok(!up.seen.at(-1)!.raw.includes('cache_control'));
  } finally { await p.close(); await up.close(); }
});

// --- vérification, RAG, intégrité -------------------------------------------------------------------------------------
test('proxy : RAG revérifié, bibliothèques par session, messages entiers', async () => {
  const up = await upstream(); const store = new MARContentStore();
  const { MARDocumentIngester } = await import('../src/index.js');
  const ing = new MARDocumentIngester({ store, library: 'lib-droit' });
  ing.ingestText('code.txt', 'Le délai de prescription est de cinq ans.\n\nLa mise en demeure doit être écrite.');
  const p = await proxyFor(up, { store, rag: new StubRag(), sessions: { avocat: { libraries: ['lib-droit'] }, medecin: {} } });
  try {
    await post(p.url, chat('Quel est le délai de prescription ?'), { 'x-mar-session': 'avocat' });
    assert.ok(up.seen[0].raw.includes('cinq ans'), 'passage du document attendu pour l\'avocat');
    assert.ok(up.seen[0].raw.includes('code.txt'));
    await post(p.url, chat('Quel est le délai de prescription ?'), { 'x-mar-session': 'medecin' });
    assert.ok(!up.seen[1].raw.includes('cinq ans'), 'le médecin n\'a pas la bibliothèque de l\'avocat');
  } finally { await p.close(); await up.close(); }
});

test('proxy : mémoire altérée sur le disque → erreur 500 et l\'amont n\'est jamais appelé', async () => {
  const dir = tmp(); const up = await upstream();
  const store = new MARDiskStore({ dir, durable: false });
  const p = await proxyFor(up, { windowSize: 100_000 }, store);
  try {
    await post(p.url, chat('Secret numéro un'));
    const dirContent = path.join(dir, 'content');
    const file = fs.readdirSync(dirContent).flatMap((d) => fs.readdirSync(path.join(dirContent, d)).map((f) => path.join(dirContent, d, f)))[0];
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('Secret numéro un', 'Secret falsifié'));
    // la copie en cache est écartée : on rouvre le store comme après un redémarrage
    const p2 = await proxyFor(up, { windowSize: 100_000 }, new MARDiskStore({ dir, durable: false }));
    const before = up.seen.length;
    const r = await post(p2.url, chat('Et maintenant ?'));
    assert.equal(r.status, 500);
    assert.equal(((await r.json()) as any).error.code, 'mar_integrity_error');
    assert.equal(up.seen.length, before, 'l\'amont ne doit pas recevoir de mémoire altérée');
    await p2.close();
  } finally { await p.close(); await up.close(); }
});

test('multi-agents : médecin et avocat sur le même store disque, fenêtres séparées, chaînes séparées, intégrité globale', async () => {
  const dir = tmp(); const up = await upstream();
  const store = new MARDiskStore({ dir, durable: false });
  const p = await proxyFor(up, { sessions: { medecin: { windowSize: 256 }, avocat: { windowSize: 100_000 } } }, store);
  try {
    const med = conversation(`${p.url.replace('/v1', '')}/s/medecin/v1`, Array.from({ length: 12 }, (_, i) => `Patient ${i} ${'symptôme '.repeat(12)}`));
    const avo = conversation(`${p.url.replace('/v1', '')}/s/avocat/v1`, Array.from({ length: 12 }, (_, i) => `Dossier ${i} ${'clause '.repeat(12)}`));
    await Promise.all([med, avo]);
    assert.deepEqual(store.tabs().sort(), ['avocat', 'medecin']);
    const sent = (s: string) => up.seen.filter((x) => x.raw.includes(s));
    assert.ok(sent('Dossier').every((x) => !x.raw.includes('Patient')), 'fuite médecin → avocat');
    assert.ok(sent('Patient').every((x) => !x.raw.includes('Dossier')), 'fuite avocat → médecin');
    const tokens = (s: Seen) => Math.ceil(Buffer.byteLength(s.json.messages.map((m: any) => m.content).join(''), 'utf8') / 4);
    assert.ok(tokens(sent('Patient 11')[0]) <= 256);
    assert.ok(tokens(sent('Dossier 11')[0]) > 256, 'la fenêtre de l\'avocat est plus large');
    const report = marVerifyAll(store, { deep: true });
    assert.equal(report.length, 2);
    assert.ok(report.every((r) => r.ok), JSON.stringify(report));
  } finally { await p.close(); await up.close(); }
});

// --- sécurité ---------------------------------------------------------------------------------------------------------
const rawRequest = (port: number, method: string, urlPath: string, headers: Record<string, string>, body?: string) => new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }>((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
    const chunks: Buffer[] = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text: Buffer.concat(chunks).toString() }));
  });
  req.on('error', reject); req.end(body);
});

test('sécurité : Host étranger refusé, content-type non JSON refusé, corps JSON invalide, route inconnue', async () => {
  const up = await upstream(); const p = await proxyFor(up); const port = Number(new URL(p.url).port);
  try {
    const body = JSON.stringify(chat('x'));
    assert.equal((await rawRequest(port, 'POST', '/v1/chat/completions', { host: 'evil.example', 'content-type': 'application/json' }, body)).status, 403);
    assert.equal((await rawRequest(port, 'POST', '/v1/chat/completions', { host: `localhost:${port}`, 'content-type': 'text/plain' }, body)).status, 415);
    assert.equal((await rawRequest(port, 'POST', '/v1/chat/completions', { host: `localhost:${port}`, 'content-type': 'application/json' }, '{pas du json')).status, 400);
    assert.equal((await rawRequest(port, 'GET', '/admin', { host: `localhost:${port}` })).status, 404);
    assert.equal(up.seen.length, 0);
  } finally { await p.close(); await up.close(); }
});

test('sécurité : CORS fermé par défaut ; ouvert seulement pour les origines déclarées ; \'*\' exige un jeton', async () => {
  const up = await upstream(); const p = await proxyFor(up, { allowedOrigins: ['https://app.example'] }); const port = Number(new URL(p.url).port);
  try {
    const pre = (origin: string) => rawRequest(port, 'OPTIONS', '/v1/chat/completions', { host: `localhost:${port}`, origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type,authorization,x-stainless-os' });
    const bad = await pre('https://evil.example');
    assert.equal(bad.status, 403); assert.equal(bad.headers['access-control-allow-origin'], undefined);
    const ok = await pre('https://app.example');
    assert.equal(ok.status, 204);
    assert.equal(ok.headers['access-control-allow-origin'], 'https://app.example');
    assert.match(String(ok.headers['access-control-allow-headers']), /x-stainless-os/);
    // Un POST simple (form/multipart) ne déclenche pas forcément de pré-vol : l'origine
    // doit être refusée sur la requête réelle, pas seulement privée d'en-têtes CORS.
    const actual = await rawRequest(port, 'POST', '/v1/files', { host: `localhost:${port}`, origin: 'https://evil.example', 'content-type': 'text/plain' }, 'upload');
    assert.equal(actual.status, 403);
    assert.equal(up.seen.length, 0, 'une origine refusée ne doit jamais atteindre l’amont');
    const remote = new MAROpenAIProxy({ store: new MARContentStore(), upstreamUrl: up.url });
    await assert.rejects(() => remote.listen(0, '0.0.0.0'), /écoute distante refusée sans accessToken/);
  } finally { await p.close(); await up.close(); }
  assert.throws(() => new MAROpenAIProxy({ store: new MARContentStore(), upstreamUrl: 'http://x/v1', allowedOrigins: ['*'] }), /accessToken/);
});

test('sécurité : écoute locale en IPv6 (::1) sur machine avec IPv6', { skip: IPV6_LOOPBACK ? false : 'IPv6 (::1) indisponible sur cette machine' }, async () => {
  const up = await upstream();
  const ipv6 = new MAROpenAIProxy({ store: new MARContentStore(), upstreamUrl: up.url });
  try {
    const local6 = await ipv6.listen(0, '::1');
    assert.match(local6.url, /^http:\/\/\[::1\]:\d+\/v1$/);
  } finally { await ipv6.close(); await up.close(); }
});

test('sécurité : jeton d\'accès, clé configurée qui remplace celle du client', async () => {
  const up = await upstream(); const token = 't'.repeat(24);
  const p = await proxyFor(up, { apiKey: 'sk-vraie-cle', accessToken: token });
  try {
    assert.equal((await post(p.url, chat('x'))).status, 401);
    assert.equal((await post(p.url, chat('x'), { authorization: 'Bearer faux' })).status, 401);
    assert.equal(up.seen.length, 0);
    const r = await post(p.url, chat('x'), { authorization: `Bearer ${token}` });
    assert.equal(r.status, 200);
    assert.equal(up.seen[0].headers.authorization, 'Bearer sk-vraie-cle');
    assert.ok(!up.seen[0].raw.includes(token));
  } finally { await p.close(); await up.close(); }
  assert.throws(() => new MAROpenAIProxy({ store: new MARContentStore(), upstreamUrl: 'http://x/v1', accessToken: 'a'.repeat(20) }), /apiKey/);
});

// --- relais, erreurs --------------------------------------------------------------------------------------------------
test('proxy : /v1/models, embeddings (JSON) et envoi de fichier (multipart) relayés sans interprétation', async () => {
  const up = await upstream(); const p = await proxyFor(up);
  try {
    const m = await fetch(p.url + '/models');
    assert.deepEqual(((await m.json()) as any).data[0].id, 'm');
    const emb = JSON.stringify({ model: 'e', input: ['a', 'b'] });
    const e = await fetch(p.url + '/embeddings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: emb });
    assert.equal(await e.text(), emb);
    const form = new FormData(); form.append('model', 'whisper-1'); form.append('file', new Blob([new Uint8Array([0, 1, 2, 255, 254])]), 'a.wav');
    const a = await fetch(p.url + '/audio/transcriptions', { method: 'POST', body: form });
    assert.equal(a.status, 200);
    const sent = up.seen.at(-1)!;
    assert.match(String(sent.headers['content-type']), /^multipart\/form-data; boundary=/);
    assert.equal(sent.method, 'POST');
    assert.equal(fs.existsSync('x'), false);
  } finally { await p.close(); await up.close(); }
});

test('proxy : erreur de l\'amont relayée telle quelle (statut, corps, en-têtes), rien n\'est scellé ; amont injoignable = 502', async () => {
  const up = await upstream((_q, res) => { res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '7', 'x-ratelimit-remaining-requests': '0' }); res.end('{"error":{"message":"Rate limit","type":"requests","code":"rate_limit_exceeded"}}'); });
  const p = await proxyFor(up);
  try {
    const r = await post(p.url, chat('Bonjour'));
    assert.equal(r.status, 429);
    assert.equal(r.headers.get('retry-after'), '7');
    assert.equal(((await r.json()) as any).error.code, 'rate_limit_exceeded');
    assert.deepEqual(sealedItems(p.store, 'default'), []);
  } finally { await p.close(); await up.close(); }
  const dead = await proxyFor({ url: 'http://127.0.0.1:1/v1' });
  try { assert.equal((await post(dead.url, chat('x'))).status, 502); } finally { await dead.close(); }
});

test('proxy : un seul tour à la fois par session (409), sessions différentes en parallèle', async () => {
  let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
  const up = await upstream(async (_q, res, s) => { if (s.json?.messages?.at(-1)?.content === 'lent') await gate; defaultHandler(_q, res, s, 1); });
  const p = await proxyFor(up);
  try {
    const slow = post(p.url, chat('lent'), { 'x-mar-session': 'a' });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal((await post(p.url, chat('rapide'), { 'x-mar-session': 'a' })).status, 409);
    assert.equal((await post(p.url, chat('rapide'), { 'x-mar-session': 'b' })).status, 200);
    release();
    assert.equal((await slow).status, 200);
    assert.equal((await post(p.url, chat('encore'), { 'x-mar-session': 'a' })).status, 200);
  } finally { await p.close(); await up.close(); }
});

test('proxy : nom de session invalide refusé', async () => {
  const up = await upstream(); const p = await proxyFor(up);
  try {
    assert.equal((await post(p.url, chat('x'), { 'x-mar-session': '../etc' })).status, 400);
    assert.equal(up.seen.length, 0);
  } finally { await p.close(); await up.close(); }
});
