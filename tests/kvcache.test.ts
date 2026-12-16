import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as http from 'node:http';
import { MARContentStore } from '../src/content-store.js';
import { MARAgent } from '../src/adapters/mar-agent.js';
import { MARDocumentIngester } from '../src/ingest.js';
import { marExportFile, marImportFile, marReadFile, marVerifyFile } from '../src/mar-file.js';
import { MARKVStore, computeModelFingerprint, computeRuntimeFingerprint, marKvCapture, marKvDecide, marKvDecode, marKvEncode, marKvPeek, marKvResume, marModelDiff, marSha256File, type MARKVEngine, type MARKVState, type MARModelInfo, type MARRuntimeConfig } from '../src/kvcache.js';
import { MARLlamaCpp } from '../src/adapters/mar-llamacpp.js';
import { MARVLLM } from '../src/adapters/mar-vllm.js';
import { POSIX_ONLY } from './helpers/platform.js';
import { MAROllama } from '../src/adapters/mar-ollama.js';
import { zipRead, zipWrite } from '../src/zip.js';
import { main } from '../src/cli.js';

const h = (s: string): string => crypto.createHash('sha256').update(s).digest('hex');
const TEXT = 'Le rapport annuel décrit la mission. '.repeat(40);
const BASE: MARModelInfo = { weightsSha256: h('gguf-A'), chatTemplate: '{{ messages }}', prefix: 'Tu es un assistant.' };

/** Moteur factice : l'état est une fonction du texte lu (pour la tuyauterie, pas pour valider un vrai moteur). */
/** Configuration d'exécution du moteur factice. */
const RUNTIME: MARRuntimeConfig = { contextLength: 4096, ropeScaling: 'none', loras: [], kvFormat: 'f16/f16', options: {} };

class FakeEngine implements MARKVEngine {
  engine = 'fake'; version = 'b1000'; loaded?: MARKVState; fail = false;
  constructor(public info: MARModelInfo = BASE, public runtime: MARRuntimeConfig = RUNTIME) {}
  runtimeConfig() { return this.runtime; }
  async resetState() { this.loaded = undefined; }
  engineVersion() { return this.version; }
  modelInfo() { return this.info; }
  async prefill(src: Parameters<MARKVEngine['prefill']>[0]): Promise<MARKVState> {
    const t = src.kind === 'text' ? Buffer.from(src.text) : Buffer.from(src.data);
    return { engine: this.engine, engineVersion: this.version, tokens: Math.ceil(t.length / 4), blob: crypto.createHash('sha512').update(t).digest() };
  }
  async loadState(s: MARKVState) { if (this.fail) throw new Error("format d'état inconnu"); this.loaded = s; }
}

const sealDoc = async (store: MARContentStore, text = TEXT) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kv-'));
  const f = path.join(dir, 'rapport.txt'); fs.writeFileSync(f, text);
  await new MARDocumentIngester({ store, library: 'lib-test', agent: new MARAgent({ onSeal: store.onSeal }) }).ingestFile(f);
  return f;
};

test('MARKVStore : cache privé (0600) et répertoire privé (0700) sous POSIX', { skip: POSIX_ONLY }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mar-kv-private-'));
  try {
    const dir = path.join(root, 'kvcache'); const store = new MARKVStore(dir);
    const { bytes } = await marKvCapture(new FakeEngine(), { kind: 'text', text: TEXT });
    const id = store.put(bytes); const file = path.join(dir, `${id}.kvc`);
    assert.equal(fs.statSync(file).mode & 0o077, 0);
    assert.equal(fs.statSync(dir).mode & 0o077, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('empreinte : SHA-256 du GGUF + template + préfixe ; le nom ou la quantification ne suffisent pas', () => {
  const a = computeModelFingerprint(BASE);
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(a, computeModelFingerprint({ ...BASE, chatTemplate: undefined, chatTemplateSha256: h('{{ messages }}') }));
  assert.notEqual(a, computeModelFingerprint({ ...BASE, weightsSha256: h('gguf-B') }));
  assert.notEqual(a, computeModelFingerprint({ ...BASE, chatTemplate: '{{ autre }}' }));
  assert.notEqual(a, computeModelFingerprint({ ...BASE, prefix: 'Tu es un pirate.' }));
  assert.deepEqual(marModelDiff(BASE, { ...BASE, chatTemplate: 'x', prefix: 'y' }), ['chatTemplate', 'prefix']);
  assert.throws(() => computeModelFingerprint({ name: 'llama3', quantization: 'Q4_K_M' } as unknown as MARModelInfo), /weightsSha256/);
  assert.throws(() => computeModelFingerprint({ weightsSha256: h('x'), prefix: '' }), /chatTemplate/);
  assert.doesNotThrow(() => computeModelFingerprint({ ...BASE, prefix: '' }), 'préfixe vide admis');
});

test('marSha256File : même résultat qu\'un hachage en mémoire', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'g-')), 'm.gguf'); const d = crypto.randomBytes(3 * 1024 * 1024 + 17); fs.writeFileSync(f, d);
  assert.equal(marSha256File(f), crypto.createHash('sha256').update(d).digest('hex'));
});

test('enveloppe : aller-retour ; le blob du moteur est conservé tel quel ; chaque octet modifié est refusé', async () => {
  const { bytes, header } = await marKvCapture(new FakeEngine(), { kind: 'text', text: TEXT });
  const c = marKvDecode(bytes);
  assert.equal(c.blob.length, header.blobBytes); assert.deepEqual(marKvPeek(bytes), header);
  assert.equal(c.blob.toString('hex'), crypto.createHash('sha512').update(TEXT).digest('hex'));
  for (let i = 0; i < bytes.length; i++) { const b = Buffer.from(bytes); b[i] ^= 1; assert.throws(() => marKvDecode(b), /KV|cache/, `octet ${i}`); }
  assert.throws(() => marKvDecode(bytes.subarray(0, bytes.length - 1)));
  assert.throws(() => marKvDecode(bytes, { maxBytes: 10 }), /limite/);
  const gz = marKvEncode({ model: BASE, runtime: RUNTIME, source: header.source, state: { engine: 'x', engineVersion: '1', tokens: 1, blob: new Uint8Array(100000) }, compress: true });
  assert.ok(gz.length < 2000); assert.equal(marKvDecode(gz).blob.length, 100000);
});

test('compression : ratio mesuré sur des flottants réalistes (faible) — chiffre cité dans docs/KVCACHE.md', () => {
  // des float16 « de type activation » : gaussiens, donc quasi incompressibles
  const n = 1 << 18; const f = new Float32Array(n);
  let s = 1; const rnd = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
  for (let i = 0; i < n; i++) f[i] = (rnd() + rnd() + rnd() + rnd() - 2) * 0.5;
  const raw = Buffer.from(f.buffer);
  const gz = marKvEncode({ model: BASE, runtime: RUNTIME, source: { kind: 'text', sha256: h('s') }, state: { engine: 'x', engineVersion: '1', tokens: 1, blob: raw }, compress: true });
  const ratio = gz.length / raw.length;
  console.log(`# ratio gzip float32 gaussien : ${(ratio * 100).toFixed(1)} % de la taille d'origine`);
  assert.ok(ratio > 0.6, `ratio ${ratio}`);
});

test('invalidation : poids, template, préfixe, source, moteur, version du moteur → ignoré sans erreur', async () => {
  const eng = new FakeEngine();
  const { bytes, header } = await marKvCapture(eng, { kind: 'text', text: TEXT });
  const act = { model: BASE, source: header.source, engine: 'fake', engineVersion: 'b1000', runtimeFingerprint: computeRuntimeFingerprint(RUNTIME) };
  assert.equal(marKvDecide(bytes, act).use, true);
  const reason = (a: object) => (marKvDecide(bytes, { ...act, ...a }) as { reason: string }).reason;
  assert.equal(reason({ model: { ...BASE, weightsSha256: h('gguf-B') } }), 'model');
  assert.equal(reason({ model: { ...BASE, chatTemplate: 'autre' } }), 'chat-template');
  assert.equal(reason({ model: { ...BASE, prefix: 'autre system prompt' } }), 'prefix');
  assert.equal(reason({ source: { kind: 'text', sha256: h('autre') } }), 'source');
  assert.equal(reason({ source: { kind: 'media', sha256: header.source.sha256 } }), 'source');
  assert.equal(reason({ engine: 'vllm' }), 'engine');
  assert.equal(reason({ engineVersion: 'b2000' }), 'engine');
  assert.equal(reason({ runtimeFingerprint: h('autre configuration') }), 'runtime');
  assert.equal((marKvDecide(undefined, act) as { reason: string }).reason, 'absent');
  const bad = Buffer.from(bytes); bad[bad.length - 40] ^= 1;
  assert.equal((marKvDecide(bad, act) as { reason: string }).reason, 'corrupt');
});

test('reprise : injection si tout correspond ; autre modèle ou loadState refusé → fallback sans erreur', async () => {
  const eng = new FakeEngine();
  const { bytes, header } = await marKvCapture(eng, { kind: 'text', text: TEXT });
  const ok = await marKvResume(eng, bytes, header.source);
  assert.equal(ok.used, true); assert.equal(ok.tokensSkipped, header.tokens); assert.ok(eng.loaded);
  const other = new FakeEngine({ ...BASE, weightsSha256: h('gguf-B') });
  const r = await marKvResume(other, bytes, header.source);
  assert.equal(r.used, false); assert.match(r.reason!, /^model/); assert.equal(other.loaded, undefined);
  eng.fail = true; eng.loaded = undefined;
  const f = await marKvResume(eng, bytes, header.source);
  assert.equal(f.used, false); assert.match(f.reason!, /loadState/);
});

test('.mar : sans cache → version 2 ; avec cache → v3, EMPREINTE seule par défaut, octets en opt-in', async () => {
  const store = new MARContentStore(); const f = await sealDoc(store);
  const plain = await marExportFile(store, { sessions: 'all' });
  assert.equal(plain.manifest.version, 2); assert.equal(plain.manifest.kv, undefined);
  const { bytes, header } = await marKvCapture(new FakeEngine(), { kind: 'text', text: fs.readFileSync(f, 'utf8') });
  assert.equal(header.source.sha256, crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex'));
  const hashOnly = await marExportFile(store, { sessions: 'all', kvCaches: [bytes] });
  assert.equal(hashOnly.manifest.version, 3); assert.equal(hashOnly.manifest.kv![0].embedded, false);
  assert.equal(marReadFile(hashOnly.bytes).kvFiles.size, 0); assert.ok(hashOnly.bytes.length < bytes.length + plain.bytes.length + 2000);
  const emb = await marExportFile(store, { sessions: 'all', kvCaches: [bytes], kvEmbed: true });
  assert.equal(emb.manifest.kv![0].embedded, true); assert.equal(marReadFile(emb.bytes).kvFiles.size, 1);
  assert.equal(marVerifyFile(emb.bytes).ok, true);
  const kvDir = new MARKVStore(fs.mkdtempSync(path.join(os.tmpdir(), 'kvs-')));
  const rep = await marImportFile(emb.bytes, { store: new MARContentStore(), kv: kvDir });
  assert.equal(rep.kv.stored, 1); assert.equal(kvDir.list().length, 1);
  assert.equal((await marImportFile(hashOnly.bytes, { store: new MARContentStore(), kv: kvDir })).kv.stored, 0);
  assert.equal((await marImportFile(emb.bytes, { store: new MARContentStore() })).kv.stored, 0, 'sans magasin : ignoré, sans erreur');
});

test('alerte au-delà de 500 Mo embarqués', async () => {
  const store = new MARContentStore(); const f = await sealDoc(store);
  const { bytes } = await marKvCapture(new FakeEngine(), { kind: 'text', text: fs.readFileSync(f, 'utf8') });
  const r = await marExportFile(store, { sessions: 'all', kvCaches: [bytes], kvEmbed: true });
  assert.deepEqual(r.kvWarnings, []);
  const w = await marExportFile(store, { sessions: 'all', kvCaches: [bytes], kvEmbed: true, kvWarnBytes: 10 });
  assert.equal(w.kvWarnings.length, 1); assert.match(w.kvWarnings[0], /seuil/);
  assert.deepEqual((await marExportFile(store, { sessions: 'all', kvCaches: [bytes], kvWarnBytes: 10 })).kvWarnings, [], 'pas d\'alerte sans embarquement');
});

test('.mar avec KV : source absente refusée à l\'export ; KV corrompu, ajouté ou retiré après coup → refusé', async () => {
  const store = new MARContentStore(); const f = await sealDoc(store);
  const orphan = (await marKvCapture(new FakeEngine(), { kind: 'text', text: 'autre texte jamais scellé' })).bytes;
  await assert.rejects(marExportFile(store, { sessions: 'all', kvCaches: [orphan] }), /source brute/);
  assert.equal((await marExportFile(store, { sessions: 'all', kvCaches: [orphan], kvSkipUnrelated: true })).manifest.kv, undefined);
  const good = (await marKvCapture(new FakeEngine(), { kind: 'text', text: fs.readFileSync(f, 'utf8') })).bytes;
  const res = await marExportFile(store, { sessions: 'all', kvCaches: [good], kvEmbed: true });
  const z = zipRead(res.bytes, { requireSeal: true });
  const name = [...z.keys()].find((k) => k.startsWith('kvcache/'))!;
  const rezip = (mut: (n: string, d: Buffer) => Buffer | undefined, extra: { name: string; data: Buffer }[] = []) => zipWrite([...[...z.entries()].flatMap(([n, d]) => { const r = mut(n, d); return r ? [{ name: n, data: r }] : []; }), ...extra]);
  // bit-flip dans l'enveloppe, archive re-zippée (la somme ZIP est refaite : c'est le manifeste qui refuse)
  for (const pos of [20, 100, z.get(name)!.length - 50]) { const ev = Buffer.from(z.get(name)!); ev[pos] ^= 1; assert.equal(marVerifyFile(rezip((n, d) => (n === name ? ev : d))).ok, false, `octet ${pos}`); }
  assert.equal(marVerifyFile(rezip((n, d) => d, [{ name: 'kvcache/x.kvc', data: good }])).ok, false, 'cache ajouté hors manifeste');
  assert.equal(marVerifyFile(rezip((n, d) => (n === name ? undefined : d))).ok, false, 'cache retiré');
  const m = JSON.parse(z.get('manifest.json')!.toString('utf8')); m.version = 2;
  assert.equal(marVerifyFile(rezip((n, d) => (n === 'manifest.json' ? Buffer.from(JSON.stringify(m, null, 1)) : d))).ok, false, 'kv dans un v2');
});

test('.mar avec KV mais sans le média source (empreinte seule) : importable, vérifiable, le calcul reprendra de la source', async () => {
  const store = new MARContentStore(); const f = await sealDoc(store);
  const { bytes } = await marKvCapture(new FakeEngine(), { kind: 'text', text: fs.readFileSync(f, 'utf8') });
  const r = await marExportFile(store, { sessions: 'all', kvCaches: [bytes] });
  const dst = new MARContentStore();
  const rep = await marImportFile(r.bytes, { store: dst, kv: new MARKVStore(fs.mkdtempSync(path.join(os.tmpdir(), 'kvx-'))) });
  assert.equal(rep.kv.stored, 0); assert.ok(rep.imported >= 1);
  assert.equal(marVerifyFile((await marExportFile(dst, { sessions: 'all' })).bytes).ok, true);
  // et reprise sur un autre modèle : aucun cache disponible/valide → fallback, aucune erreur
  const none = await marKvResume(new FakeEngine({ ...BASE, weightsSha256: h('gguf-B') }), bytes, marKvPeek(bytes).source);
  assert.equal(none.used, false);
});

/** Faux llama-server : /props, /completion (prefill), /slots save|restore, /v1/chat/completions. */
async function fakeLlama(slotDir: string) {
  const calls: { url: string; body: any }[] = [];
  const srv = http.createServer((req, res) => {
    let body = ''; req.on('data', (c) => (body += c)); req.on('end', () => {
      const j = body ? JSON.parse(body) : {}; calls.push({ url: req.url!, body: j });
      const send = (o: unknown) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(o)); };
      if (req.url === '/props') return send({ chat_template: BASE.chatTemplate, build_info: 'b4567-abc', default_generation_settings: { n_ctx: 4096 } });
      if (req.url === '/completion') return send({ tokens_evaluated: 123 });
      if (req.url!.endsWith('action=save')) { fs.writeFileSync(path.join(slotDir, j.filename), Buffer.from('ETAT-LLAMA-CPP-OPAQUE')); return send({}); }
      if (req.url!.endsWith('action=restore')) { assert.equal(fs.readFileSync(path.join(slotDir, j.filename)).toString(), 'ETAT-LLAMA-CPP-OPAQUE'); return send({}); }
      if (req.url === '/v1/chat/completions') { const restored = calls.some((c) => c.url.endsWith('action=restore')); return send({ choices: [{ message: { content: 'réponse' } }], usage: { prompt_tokens: 150, completion_tokens: 3 }, timings: { prompt_n: restored ? 7 : 150 } }); }
      res.statusCode = 404; res.end('{}');
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  return { srv, calls, url: `http://127.0.0.1:${(srv.address() as { port: number }).port}` };
}

test('MARLlamaCpp : capture → scellement → injection → réponse (faux llama-server)', async () => {
  const slotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slots-'));
  const { srv, calls, url } = await fakeLlama(slotDir);
  try {
    const store = new MARContentStore(); const f = await sealDoc(store);
    const llama = new MARLlamaCpp({ baseUrl: url, slotPath: slotDir, weightsSha256: BASE.weightsSha256, system: BASE.prefix, store });
    const text = fs.readFileSync(f, 'utf8');
    const { bytes, header } = await marKvCapture(llama, { kind: 'text', text });
    assert.equal(header.tokens, 123); assert.equal(header.engine, 'llama.cpp'); assert.equal(header.engineVersion, 'b4567-abc');
    assert.equal(marKvDecode(bytes).blob.toString(), 'ETAT-LLAMA-CPP-OPAQUE', 'octets du moteur inchangés');
    const first = await llama.chat('t', 'Que dit le rapport ?');
    assert.equal(first.promptEvaluatedTokens, 150);
    // scellé dans le .mar (octets embarqués), puis « machine B » : même modèle → injection
    const res = await marExportFile(store, { sessions: 'all', kvCaches: [bytes], kvEmbed: true });
    const kvDir = new MARKVStore(fs.mkdtempSync(path.join(os.tmpdir(), 'kvb-')));
    await marImportFile(res.bytes, { store: new MARContentStore(), kv: kvDir });
    const stored = kvDir.findBySource(header.source)[0];
    const r = await marKvResume(llama, stored, header.source);
    assert.equal(r.used, true);
    const second = await llama.chat('t', 'Une autre question ?');
    assert.equal(second.promptEvaluatedTokens, 7, 'le prefill du document tombe ; la question reste prefillée');
    assert.ok(calls.some((c) => c.url.endsWith('action=restore')));
    assert.deepEqual(fs.readdirSync(slotDir), [], 'fichiers temporaires nettoyés');
    // autre modèle sur B : ignoré, sans erreur, et le serveur n'est pas sollicité pour restaurer
    const n = calls.filter((c) => c.url.endsWith('action=restore')).length;
    const other = new MARLlamaCpp({ baseUrl: url, slotPath: slotDir, weightsSha256: h('gguf-B'), system: BASE.prefix });
    assert.equal((await marKvResume(other, stored, header.source)).used, false);
    assert.equal(calls.filter((c) => c.url.endsWith('action=restore')).length, n);
    await assert.rejects(llama.prefill({ kind: 'media', data: new Uint8Array(1) }), /texte/);
    await assert.rejects(new MARLlamaCpp({ baseUrl: url, slotPath: slotDir }).modelInfo(), /weightsSha256/);
  } finally { srv.close(); }
});

test('MARLlamaCpp : captureKVCache à l\'ingestion ; capture échouée ne bloque pas l\'ingestion', async () => {
  assert.throws(() => new MARLlamaCpp({ captureKVCache: true }), /kvStore/);
  const slotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slots-'));
  const { srv, url } = await fakeLlama(slotDir);
  try {
    const kvStore = new MARKVStore(fs.mkdtempSync(path.join(os.tmpdir(), 'kvo-')));
    const o = new MARLlamaCpp({ baseUrl: url, slotPath: slotDir, weightsSha256: BASE.weightsSha256, captureKVCache: true, kvStore });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kvd-')); const f = path.join(dir, 'a.txt'); fs.writeFileSync(f, TEXT);
    assert.equal((await o.ingestFile(f)).skipped, false); assert.equal(o.kvCaptured.length, 1); assert.equal(kvStore.list().length, 1);
    srv.close();
    const g = path.join(dir, 'b.txt'); fs.writeFileSync(g, 'autre document. '.repeat(30));
    assert.equal((await o.ingestFile(g)).skipped, false); assert.ok(o.lastKVError);
  } finally { srv.close(); }
});

test('MAROllama seul : captureKVCache refusé (Ollama n\'expose pas le KV) ; vLLM : chat sans KV', async () => {
  assert.throws(() => new MAROllama({ model: 'm', captureKVCache: true }), /kvEngine/);
  const srv = http.createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { assert.equal(req.url, '/v1/chat/completions'); assert.equal(req.headers.authorization, 'Bearer k'); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: { content: 'ok vllm' } }], usage: { prompt_tokens: 9, completion_tokens: 2 } })); }); });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const v = new MARVLLM({ model: 'm', baseUrl: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, apiKey: 'k' });
    const t = await v.chat('a', 'salut'); assert.equal(t.text, 'ok vllm'); assert.equal(v.history('a').length, 2);
    assert.equal('prefill' in v, false, 'pas de cache KV avec vLLM');
  } finally { srv.close(); }
});

test('CLI : export (empreinte seule / --with-kv), kvcache-info, import --kv', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kvc-')); const out: string[] = [];
  const io = { cwd: dir, out: (s: string) => out.push(s), err: (s: string) => out.push(s), env: {} } as unknown as Parameters<typeof main>[1];
  const f = path.join(dir, 'doc.txt'); fs.writeFileSync(f, TEXT);
  assert.equal(await main(['ingest', f, '--dir', 'a'], io), 0);
  const { bytes } = await marKvCapture(new FakeEngine(), { kind: 'text', text: TEXT });
  new MARKVStore(path.join(dir, 'a', 'kvcache')).put(bytes);
  assert.equal(await main(['export', '--all', '-y', '--no-media', '--dir', 'a', '-o', 'x.mar'], io), 0);
  assert.match(out.join(''), /empreinte seule/);
  assert.equal(await main(['export', '--all', '-y', '--no-media', '--with-kv', '--dir', 'a', '-o', 'y.mar'], io), 0);
  assert.match(out.join(''), /octets embarqués/);
  out.length = 0; assert.equal(await main(['kvcache-info', 'y.mar'], io), 0); assert.match(out.join(''), /octets embarqués/); assert.match(out.join(''), /fake b1000/);
  out.length = 0; assert.equal(await main(['kvcache-info', 'x.mar'], io), 0); assert.match(out.join(''), /empreinte seule/);
  assert.equal(await main(['verify', 'y.mar'], io), 0);
  assert.equal(await main(['import', 'y.mar', '--kv', '--dir', 'b'], io), 0);
  assert.equal(new MARKVStore(path.join(dir, 'b', 'kvcache')).list().length, 1);
  assert.equal(await main(['export', '--all', '-y', '--no-media', '--no-kv', '--dir', 'a', '-o', 'z.mar'], io), 0);
  assert.equal(marReadFile(fs.readFileSync(path.join(dir, 'z.mar'))).manifest.kv, undefined);
  assert.equal(await main(['seal-kvcache', f], io), 2);
});
