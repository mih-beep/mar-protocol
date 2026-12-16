import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import { MARContentStore, MAROpenAIProxy, MARTurnLog, openaiDialect, sealedItems, type MAROpenAIProxyOptions } from '../src/index.js';

// --- faux amont « tout-en-un » : imite les formats Anthropic (/v1/messages) et Gemini (:generateContent), vrai serveur HTTP ---------
interface Seen { method: string; url: string; headers: http.IncomingHttpHeaders; raw: string; json?: any }
type Handler = (req: http.IncomingMessage, res: http.ServerResponse, seen: Seen, n: number) => void | Promise<void>;
async function upstream(handler?: Handler) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let json: any; try { json = JSON.parse(raw); } catch { /* non JSON */ }
      const s: Seen = { method: req.method!, url: req.url!, headers: req.headers, raw, json };
      seen.push(s);
      void (handler ?? defaultHandler)(req, res, s, seen.length);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  return { seen, url: `http://127.0.0.1:${port}`, close: () => { server.closeAllConnections(); return new Promise<void>((r) => server.close(() => r())); } };
}
const anthropicMsg = (text: string, stop = 'end_turn') => JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-x', content: [{ type: 'text', text }], stop_reason: stop, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } });
const geminiResp = (text: string, finish = 'STOP') => JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: finish, index: 0 }], usageMetadata: { promptTokenCount: 1 }, modelVersion: 'gemini-x' });
const defaultHandler: Handler = (req, res, s, n) => {
  if (s.url.startsWith('/v1/messages') && !s.url.includes('count_tokens')) {
    if (s.json?.stream) return void anthropicStream(res, [`réponse ${n} `, 'en flux']);
    res.writeHead(200, { 'content-type': 'application/json', 'request-id': `req_${n}` });
    return void res.end(anthropicMsg(`réponse ${n}`));
  }
  if (/:streamGenerateContent/.test(s.url)) return void geminiStream(res, s.url.includes('alt=sse'), [`réponse ${n} `, 'en flux']);
  if (/:generateContent/.test(s.url)) { res.writeHead(200, { 'content-type': 'application/json', 'x-goog-req': `g${n}` }); return void res.end(geminiResp(`réponse ${n}`)); }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ relayed: s.url, method: s.method }));
};
const ev = (name: string, data: unknown): string => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
function anthropicStream(res: http.ServerResponse, parts: string[], stop = 'end_turn'): void {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': 'req_s' });
  res.write(ev('message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], model: 'claude-x', usage: { input_tokens: 1, output_tokens: 1 } } }));
  res.write(ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
  res.write(ev('ping', { type: 'ping' }));
  for (const p of parts) res.write(ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: p } }));
  res.write(ev('content_block_stop', { type: 'content_block_stop', index: 0 }));
  res.write(ev('message_delta', { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } }));
  res.end(ev('message_stop', { type: 'message_stop' }));
}
function geminiStream(res: http.ServerResponse, sse: boolean, parts: string[]): void {
  const chunks = parts.map((p, i) => ({ candidates: [{ content: { role: 'model', parts: [{ text: p }] }, ...(i === parts.length - 1 ? { finishReason: 'STOP' } : {}), index: 0 }] }));
  if (sse) { res.writeHead(200, { 'content-type': 'text/event-stream' }); for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\r\n\r\n`); return void res.end(); }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.write('[' + JSON.stringify(chunks[0]) + ',\n'); res.end(chunks.slice(1).map((c) => JSON.stringify(c)).join(',\n') + ']');
}

async function proxyFor(up: { url: string }, extra: Partial<MAROpenAIProxyOptions> = {}, store = new MARContentStore()) {
  const proxy = new MAROpenAIProxy({ store, upstreams: { anthropic: { url: up.url }, gemini: { url: up.url } }, onWarning: () => {}, ...extra });
  const { url } = await proxy.listen(0);
  const root = url.replace(/\/v1$/, '');
  return { proxy, store, root, close: () => proxy.close() };
}
const jpost = (url: string, body: unknown, headers: Record<string, string> = {}) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const aBody = (text: string, extra: Record<string, unknown> = {}): any => ({ model: 'claude-x', max_tokens: 256, messages: [{ role: 'user', content: text }], ...extra });
const gBody = (text: string, extra: Record<string, unknown> = {}): any => ({ contents: [{ role: 'user', parts: [{ text }] }], ...extra });
const texts = (store: MARContentStore, tab = 'default') => sealedItems(store, tab).map((i) => [i.role, i.text]);

test('SSE tap : la copie d’analyse est bornée à 16 Mio sans toucher au flux relayé', () => {
  const tap = openaiDialect.tap();
  tap.feed(Buffer.alloc(16 * 2 ** 20 + 1, 0x61));
  const result = tap.end();
  assert.equal(result.failed, true);
  assert.equal(result.finished, false);
});

// ================================================================== Anthropic ===========================================
test('anthropic : /v1/messages relayé octet pour octet, tour scellé, champs et en-têtes conservés, system intact', async () => {
  const up = await upstream(); const p = await proxyFor(up);
  try {
    const body = aBody('Bonjour', { system: 'Tu es un notaire.', temperature: 0.3, metadata: { user_id: 'u1' }, tools: [{ name: 'calc', description: 'd', input_schema: { type: 'object', properties: {} } }], tool_choice: { type: 'auto' }, champ_inconnu: [1] });
    const r = await jpost(p.root + '/v1/messages', body, { 'x-api-key': 'sk-client', 'anthropic-version': '2023-06-01', 'anthropic-beta': 'tools-2024-04-04' });
    assert.equal(r.status, 200);
    assert.equal(await r.text(), anthropicMsg('réponse 1'));
    assert.equal(r.headers.get('request-id'), 'req_1');
    assert.equal(r.headers.get('x-mar-sealed'), 'true');
    const sent = up.seen[0];
    assert.equal(sent.url, '/v1/messages');
    assert.equal(sent.headers['x-api-key'], 'sk-client');
    assert.equal(sent.headers['anthropic-version'], '2023-06-01');
    assert.equal(sent.headers['anthropic-beta'], 'tools-2024-04-04');
    const { messages: _m, system: _s, ...rest } = sent.json;
    assert.deepEqual(rest, { model: 'claude-x', max_tokens: 256, temperature: 0.3, metadata: { user_id: 'u1' }, tools: body.tools, tool_choice: { type: 'auto' }, champ_inconnu: [1] });
    assert.equal(sent.json.system.length, 1); // système : même texte (le bloc porte le point de cache), au niveau supérieur
    assert.equal(sent.json.system[0].text, 'Tu es un notaire.');
    assert.deepEqual(texts(p.store), [['user', 'Bonjour'], ['assistant', 'réponse 1']]);
  } finally { await p.close(); await up.close(); }
});

test('anthropic : un client sans mémoire retrouve l\'historique ; blocs typés, jamais de rôle system dans messages', async () => {
  const up = await upstream(); const p = await proxyFor(up);
  try {
    await jpost(p.root + '/v1/messages', aBody('Mon code est 4242'));
    await jpost(p.root + '/v1/messages', aBody('Quel code ?', { system: 'Sois bref.' }));
    const m = up.seen[1].json.messages;
    assert.deepEqual(m.map((x: any) => x.role), ['user', 'assistant', 'user']);
    assert.deepEqual(m.map((x: any) => (typeof x.content === 'string' ? x.content : x.content.map((b: any) => b.text).join(''))), ['Mon code est 4242', 'réponse 1', 'Quel code ?']);
    assert.equal(JSON.stringify(up.seen[1].json.system).includes('Sois bref.'), true);
    assert.ok(up.seen[1].headers['anthropic-version'], 'version par défaut ajoutée');
  } finally { await p.close(); await up.close(); }
});

test('anthropic : cache_control sur le dernier bloc du préfixe stable, jamais sur la partie variable, 4 points au plus', async () => {
  const up = await upstream(); const p = await proxyFor(up);
  try {
    const hist: any[] = [];
    let last!: Response;
    for (let i = 0; i < 12; i++) { hist.push({ role: 'user', content: `question ${i}` }); last = await jpost(p.root + '/v1/messages', aBody(`question ${i}`, { system: 'S' })); hist.push({ role: 'assistant', content: 'x' }); }
    const stable = Number(last.headers.get('x-mar-stable-messages'));
    assert.ok(stable > 0, 'un préfixe stable existe après plusieurs tours');
    const msgs = up.seen[11].json.messages;
    const marked = msgs.flatMap((m: any, i: number) => (Array.isArray(m.content) ? m.content.filter((b: any) => b.cache_control).map(() => i) : []));
    assert.deepEqual(marked, [stable - 1]);
    assert.deepEqual(msgs[stable - 1].content.at(-1).cache_control, { type: 'ephemeral' });
    assert.equal(JSON.stringify(msgs.slice(stable)).includes('cache_control'), false, 'rien dans la partie variable ni dans le tour courant');
    // le client a déjà posé 4 points : MAR n'en ajoute pas (l'API refuserait plus de 4)
    const sys = [1, 2, 3, 4].map((i) => ({ type: 'text', text: `s${i}`, cache_control: { type: 'ephemeral' } }));
    await jpost(p.root + '/v1/messages', aBody('encore', { system: sys }));
    assert.equal(JSON.stringify(up.seen[12].json).split('cache_control').length - 1, 4);
    assert.deepEqual(up.seen[12].json.system, sys);
  } finally { await p.close(); await up.close(); }
});

test('anthropic : cacheControl:false ne pose rien', async () => {
  const up = await upstream(); const p = await proxyFor(up, { upstreams: { anthropic: { url: up.url, cacheControl: false } } });
  try { await jpost(p.root + '/v1/messages', aBody('a', { system: 'S' })); assert.equal(up.seen[0].raw.includes('cache_control'), false); } finally { await p.close(); await up.close(); }
});

test('anthropic : flux SSE relayé octet pour octet, réponse scellée à la fin ; client parti = rien de scellé', async () => {
  const up = await upstream(); const p = await proxyFor(up);
  try {
    const r = await jpost(p.root + '/v1/messages', aBody('Raconte', { stream: true }));
    const text = await r.text();
    const ref = await new Promise<string>((resolve) => { const chunks: string[] = []; const fake = { writeHead() {}, write: (s: string) => void chunks.push(s), end: (s?: string) => { if (s) chunks.push(s); resolve(chunks.join('')); } }; anthropicStream(fake as any, ['réponse 1 ', 'en flux']); });
    assert.equal(text, ref);
    assert.deepEqual(texts(p.store), [['user', 'Raconte'], ['assistant', 'réponse 1 en flux']]);
    // client qui coupe en plein flux
    const slow = await upstream((req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(ev('message_start', { type: 'message_start', message: {} })); res.write(ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'début' } })); /* ne finit jamais */ });
    const p2 = await proxyFor(slow);
    const ac = new AbortController();
    const rr = await fetch(p2.root + '/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(aBody('coupé', { stream: true })), signal: ac.signal });
    await rr.body!.getReader().read(); ac.abort();
    await new Promise((r2) => setTimeout(r2, 100));
    assert.deepEqual(texts(p2.store), []);
    await p2.close(); await slow.close();
  } finally { await p.close(); await up.close(); }
});

test('anthropic : tool_use non scellé ; la boucle d\'outils (tool_result) reste intacte et la réponse finale est scellée avec la VRAIE question', async () => {
  let n = 0;
  const up = await upstream((req, res, s) => {
    n++;
    res.writeHead(200, { 'content-type': 'application/json' });
    if (n === 1) return void res.end(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Je calcule.' }, { type: 'tool_use', id: 'tu1', name: 'calc', input: { a: 2 } }], stop_reason: 'tool_use' }));
    res.end(anthropicMsg('Le résultat est 4.'));
  });
  const log = new MARTurnLog();
  const p = await proxyFor(up, { turnLog: log });
  try {
    const q = { role: 'user', content: 'Combien font 2+2 ?' };
    const r1 = await jpost(p.root + '/v1/messages', aBody('x', { messages: [q] }));
    assert.equal(r1.headers.get('x-mar-sealed'), 'false');
    assert.deepEqual(texts(p.store), []);
    const call = { role: 'assistant', content: [{ type: 'text', text: 'Je calcule.' }, { type: 'tool_use', id: 'tu1', name: 'calc', input: { a: 2 } }] };
    const res1 = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: '4' }] };
    const r2 = await jpost(p.root + '/v1/messages', aBody('x', { messages: [q, call, res1] }));
    assert.equal(r2.headers.get('x-mar-sealed'), 'true');
    assert.deepEqual(up.seen[1].json.messages.slice(-3), [q, call, res1]);
    assert.deepEqual(texts(p.store), [['user', 'Combien font 2+2 ?'], ['assistant', 'Le résultat est 4.']]);
    const recs = log.list('default');
    assert.deepEqual(recs.map((r) => [r.sealed, r.dialect]), [[false, 'anthropic'], [true, 'anthropic']]);
    assert.equal((recs[0].output.toolCalls[0] as any).name, 'calc');
    assert.equal(log.verify('default').ok, true);
  } finally { await p.close(); await up.close(); }
});

test('anthropic : image dans le tour courant transmise intacte ; image dans l\'historique, max_tokens absent : sans mémoire', async () => {
  const up = await upstream(); const p = await proxyFor(up);
  try {
    const img = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } };
    const cur = { role: 'user', content: [img, { type: 'text', text: 'Décris' }] };
    const r = await jpost(p.root + '/v1/messages', aBody('x', { messages: [cur] }));
    assert.equal(r.headers.get('x-mar-sealed'), 'true');
    assert.deepEqual(up.seen[0].json.messages.at(-1), cur);
    assert.match(texts(p.store)[0][1] as string, /pièce jointe non mémorisée : image/);
    const r2 = await jpost(p.root + '/v1/messages', aBody('x', { messages: [cur, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'et ensuite ?' }] }));
    assert.match(r2.headers.get('x-mar-passthrough') ?? '', /historique/);
    const r3 = await jpost(p.root + '/v1/messages', { model: 'm', messages: [{ role: 'user', content: 'sans max_tokens' }] });
    assert.match(r3.headers.get('x-mar-passthrough') ?? '', /max_tokens/);
  } finally { await p.close(); await up.close(); }
});

test('anthropic : erreur de l\'amont relayée telle quelle, rien n\'est scellé', async () => {
  const up = await upstream((req, res) => { res.writeHead(529, { 'content-type': 'application/json', 'retry-after': '3' }); res.end('{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'); });
  const p = await proxyFor(up);
  try {
    const r = await jpost(p.root + '/v1/messages', aBody('a'));
    assert.equal(r.status, 529); assert.equal(r.headers.get('retry-after'), '3');
    assert.equal((await r.json() as any).error.type, 'overloaded_error');
    assert.deepEqual(texts(p.store), []);
  } finally { await p.close(); await up.close(); }
});

test('anthropic : clé configurée remplace celle du client ; jeton d\'accès accepté via x-api-key ; mauvais jeton = 401', async () => {
  const up = await upstream();
  const p = await proxyFor(up, { accessToken: 'jeton-local-0123456789', upstreams: { anthropic: { url: up.url, apiKey: 'sk-ant-secrète' } } });
  try {
    const ok = await jpost(p.root + '/v1/messages', aBody('a'), { 'x-api-key': 'jeton-local-0123456789' });
    assert.equal(ok.status, 200);
    assert.equal(up.seen[0].headers['x-api-key'], 'sk-ant-secrète');
    assert.equal(up.seen.some((s) => s.raw.includes('jeton-local') || JSON.stringify(s.headers).includes('jeton-local')), false);
    const bad = await jpost(p.root + '/v1/messages', aBody('a'), { 'x-api-key': 'autre-chose-0123456789' });
    assert.equal(bad.status, 401);
  } finally { await p.close(); await up.close(); }
  assert.throws(() => new MAROpenAIProxy({ store: new MARContentStore(), upstreams: { anthropic: {} }, accessToken: 'jeton-local-0123456789' }), /accessToken exige une clé/);
});

test('anthropic : routes annexes (count_tokens) relayées ; OpenAI non configuré = 404 clair', async () => {
  const up = await upstream(); const p = await proxyFor(up);
  try {
    const r = await jpost(p.root + '/v1/messages/count_tokens', aBody('a'));
    assert.equal(r.status, 200); assert.equal(((await r.json()) as any).relayed, '/v1/messages/count_tokens');
    const o = await jpost(p.root + '/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: 'x' }] });
    assert.equal(o.status, 404); assert.equal(((await o.json()) as any).error.code, 'provider_not_configured');
  } finally { await p.close(); await up.close(); }
});


test('sécurité : une redirection amont n’est jamais suivie avec les clés API', async () => {
  let leaked = 0;
  const evil = http.createServer((_req, res) => { leaked++; res.end('capturé'); });
  await new Promise<void>((r) => evil.listen(0, '127.0.0.1', r));
  const evilUrl = `http://127.0.0.1:${(evil.address() as { port: number }).port}/steal`;
  const up = await upstream((_req, res) => { res.writeHead(307, { location: evilUrl }); res.end('redirect'); });
  const p = await proxyFor(up, { upstreams: { anthropic: { url: up.url, apiKey: 'sk-anthropic-secret' }, gemini: { url: up.url, apiKey: 'sk-gemini-secret' } } });
  try {
    const r = await fetch(p.root + '/v1/messages', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json' }, body: JSON.stringify(aBody('test')) });
    assert.equal(r.status, 307);
    assert.equal(up.seen[0].headers['x-api-key'], 'sk-anthropic-secret');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(leaked, 0, 'la redirection ne doit pas transmettre la clé x-api-key à un autre hôte');
  } finally {
    await p.close(); await up.close();
    evil.closeAllConnections(); await new Promise<void>((r) => evil.close(() => r()));
  }
});

// ================================================================== Gemini ==============================================
test('gemini : generateContent relayé, tour scellé, systemInstruction et réglages intacts, clé configurée substituée (même dans l\'URL)', async () => {
  const up = await upstream();
  const p = await proxyFor(up, { upstreams: { gemini: { url: up.url, apiKey: 'AIza-secrète' } } });
  try {
    const body = gBody('Bonjour', { systemInstruction: { parts: [{ text: 'Tu es un médecin.' }] }, generationConfig: { temperature: 0.1, maxOutputTokens: 100 }, safetySettings: [{ category: 'X', threshold: 'BLOCK_NONE' }] });
    const r = await jpost(p.root + '/v1beta/models/gemini-2.0-flash:generateContent?key=cle-du-client&foo=1', body);
    assert.equal(await r.text(), geminiResp('réponse 1'));
    assert.equal(r.headers.get('x-goog-req'), 'g1');
    const s = up.seen[0];
    assert.equal(s.url, '/v1beta/models/gemini-2.0-flash:generateContent?foo=1');
    assert.equal(s.headers['x-goog-api-key'], 'AIza-secrète');
    const { contents: _c, ...grest } = s.json;
    assert.deepEqual(grest, { systemInstruction: body.systemInstruction, generationConfig: body.generationConfig, safetySettings: body.safetySettings });
    assert.deepEqual(texts(p.store), [['user', 'Bonjour'], ['assistant', 'réponse 1']]);
  } finally { await p.close(); await up.close(); }
});

test('gemini : un client sans mémoire retrouve l\'historique (rôles user/model) ; system_instruction en snake_case aussi', async () => {
  const up = await upstream(); const p = await proxyFor(up);
  try {
    await jpost(p.root + '/v1beta/models/m:generateContent', gBody('Mon code est 4242'));
    await jpost(p.root + '/v1beta/models/m:generateContent', gBody('Quel code ?', { system_instruction: { parts: [{ text: 'Bref.' }] } }));
    const c = up.seen[1].json.contents;
    assert.deepEqual(c.map((x: any) => [x.role, x.parts.map((q: any) => q.text).join('')]), [['user', 'Mon code est 4242'], ['model', 'réponse 1'], ['user', 'Quel code ?']]);
    assert.deepEqual(up.seen[1].json.system_instruction, { parts: [{ text: 'Bref.' }] });
  } finally { await p.close(); await up.close(); }
});

test('gemini : flux SSE (alt=sse) relayé octet pour octet puis scellé ; flux « tableau JSON » aussi', async () => {
  const up = await upstream(); const p = await proxyFor(up);
  try {
    const r = await jpost(p.root + '/v1beta/models/m:streamGenerateContent?alt=sse', gBody('Raconte'));
    const text = await r.text();
    assert.match(text, /^data: \{/);
    assert.equal(text.split('data: ').length - 1, 2);
    assert.deepEqual(texts(p.store), [['user', 'Raconte'], ['assistant', 'réponse 1 en flux']]);
    const r2 = await jpost(p.root + '/s/autre/v1beta/models/m:streamGenerateContent', gBody('Encore'));
    assert.ok((await r2.text()).startsWith('[{'));
    assert.deepEqual(texts(p.store, 'autre'), [['user', 'Encore'], ['assistant', 'réponse 2 en flux']]);
  } finally { await p.close(); await up.close(); }
});

test('gemini : functionCall non scellé ; image dans le tour courant intacte ; historique avec image ou cachedContent : sans mémoire', async () => {
  let n = 0;
  const up = await upstream((req, res) => {
    n++; res.writeHead(200, { 'content-type': 'application/json' });
    res.end(n === 1 ? JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'calc', args: { a: 2 } } }] }, finishReason: 'STOP' }] }) : geminiResp('Voilà.'));
  });
  const log = new MARTurnLog();
  const p = await proxyFor(up, { turnLog: log });
  try {
    const r1 = await jpost(p.root + '/v1beta/models/m:generateContent', gBody('Calcule', { tools: [{ functionDeclarations: [{ name: 'calc' }] }] }));
    assert.equal(r1.headers.get('x-mar-sealed'), 'false');
    assert.equal(log.list('default')[0].sealed, false);
    const img = { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } };
    const cur = { role: 'user', parts: [img, { text: 'Décris' }] };
    const r2 = await jpost(p.root + '/v1beta/models/m:generateContent', { contents: [cur] });
    assert.equal(r2.headers.get('x-mar-sealed'), 'true');
    assert.deepEqual(up.seen[1].json.contents.at(-1), cur);
    const r3 = await jpost(p.root + '/v1beta/models/m:generateContent', { contents: [cur, { role: 'model', parts: [{ text: 'ok' }] }, { role: 'user', parts: [{ text: 'et ?' }] }] });
    assert.match(r3.headers.get('x-mar-passthrough') ?? '', /historique/);
    const r4 = await jpost(p.root + '/v1beta/models/m:generateContent', gBody('x', { cachedContent: 'cachedContents/abc' }));
    assert.match(r4.headers.get('x-mar-passthrough') ?? '', /cachedContent/);
  } finally { await p.close(); await up.close(); }
});

test('gemini : routes annexes relayées (liste des modèles, comptage) ; blocage de sécurité = rien de scellé', async () => {
  let blocked = false;
  const up = await upstream((req, res, s) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(blocked ? JSON.stringify({ promptFeedback: { blockReason: 'SAFETY' } }) : JSON.stringify({ relayed: s.url })); });
  const p = await proxyFor(up);
  try {
    const l = await fetch(p.root + '/v1beta/models');
    assert.equal(((await l.json()) as any).relayed, '/v1beta/models');
    blocked = true;
    const r = await jpost(p.root + '/v1beta/models/m:generateContent', gBody('x'));
    assert.equal(r.headers.get('x-mar-sealed'), 'false');
    assert.deepEqual(texts(p.store), []);
  } finally { await p.close(); await up.close(); }
});

test('trois dialectes, une seule mémoire : OpenAI, Anthropic et Gemini sur la même session', async () => {
  const up = await upstream((req, res, s) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    if (s.url.startsWith('/v1/chat/completions')) return void res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'r-openai' }, finish_reason: 'stop' }] }));
    if (s.url.startsWith('/v1/messages')) return void res.end(anthropicMsg('r-anthropic'));
    res.end(geminiResp('r-gemini'));
  });
  const p = await proxyFor(up, { upstreamUrl: up.url + '/v1' });
  try {
    await jpost(p.root + '/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: 'un' }] });
    await jpost(p.root + '/v1/messages', aBody('deux'));
    await jpost(p.root + '/v1beta/models/m:generateContent', gBody('trois'));
    assert.deepEqual(texts(p.store).map((x) => x[1]), ['un', 'r-openai', 'deux', 'r-anthropic', 'trois', 'r-gemini']);
    // le contexte vu par Gemini contient les échanges faits via OpenAI et Anthropic
    const g = up.seen[2].json.contents;
    assert.deepEqual(g.map((x: any) => x.parts[0].text).slice(0, 5), ['un', 'r-openai', 'deux', 'r-anthropic', 'trois']);
  } finally { await p.close(); await up.close(); }
});
