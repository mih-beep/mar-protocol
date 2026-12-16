import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { MARAgent, MARContentStore, MARMediaStore, marExportFile, marImportFile, marMediaMessage, marReadFile, marSyncTab, marVerifyFile } from '../src/index.js';
import { MARKVError, MARKVStore, computeModelFingerprint, computeRuntimeFingerprint, marKvCapture, marKvDecide, marKvDecode, marKvEncode, marKvPeek, marKvResume, marModelDescriptor, type MARKVEngine, type MARKVState, type MARKVSourceInput, type MARModelInfo, type MARRuntimeConfig } from '../src/kvcache.js';
import { MARLlamaCpp } from '../src/adapters/mar-llamacpp.js';
import { marCanon } from '../src/turnlog.js';

// Configuration d'exécution (v3), enveloppe v2 lue-seulement, remise à zéro du moteur, import et média non embarqué.
const sha = (b: Buffer | string): string => crypto.createHash('sha256').update(b).digest('hex');
const BASE: MARModelInfo = { weightsSha256: sha('gguf-A'), chatTemplate: '{{ messages }}', prefix: 'Tu es un assistant.' };
const RUNTIME: MARRuntimeConfig = { contextLength: 4096, ropeScaling: 'none', loras: [], kvFormat: 'f16/f16', options: {} };
const TEXT = 'Le rapport annuel décrit la mission. '.repeat(40);

/** Moteur factice : `dirty` simule un état laissé à moitié écrit par un échec. */
class Engine implements MARKVEngine {
  engine = 'fake'; dirty = false; resets = 0; loaded?: MARKVState;
  constructor(public runtime: MARRuntimeConfig = RUNTIME, public info: MARModelInfo = BASE) {}
  engineVersion() { return 'b1000'; }
  modelInfo() { return this.info; }
  runtimeConfig() { return this.runtime; }
  async prefill(src: MARKVSourceInput): Promise<MARKVState> {
    if (this.dirty) throw new Error('état sale : prefill refusé');
    const t = src.kind === 'text' ? Buffer.from(src.text) : Buffer.from(src.data);
    return { engine: this.engine, engineVersion: 'b1000', tokens: Math.ceil(t.length / 4), blob: crypto.createHash('sha512').update(t).digest() };
  }
  async loadState(s: MARKVState) { this.loaded = s; }
  async resetState() { this.resets++; this.dirty = false; this.loaded = undefined; }
}

/** `loadState` écrit à moitié puis lève. */
class PartialLoad extends Engine {
  async loadState() { this.dirty = true; throw new Error('échec après écriture partielle'); }
}

/** Même échec, et la remise à zéro échoue aussi. */
class StuckEngine extends PartialLoad {
  async resetState() { throw new Error('serveur injoignable'); }
}

/** Enveloppe version 2 écrite à la main : le format v2 n'est plus émis, seulement lu. */
function legacyV2(source: { kind: 'text' | 'media'; sha256: string }, blob: Buffer): Buffer {
  const header = {
    format: 'MAR-KV', version: 2, engine: 'fake', engineVersion: 'b1000',
    modelFingerprint: computeModelFingerprint(BASE), descriptor: marModelDescriptor(BASE),
    source, tokens: 5, compression: 'none', blobBytes: blob.length, blobSha256: sha(blob),
  };
  const head = Buffer.from(marCanon(header), 'utf8');
  const len = Buffer.alloc(4); len.writeUInt32BE(head.length);
  const body = Buffer.concat([Buffer.from([0x4d, 0x41, 0x52, 0x4b, 0x56, 0x00, 0x00, 0x02]), len, head, blob]);
  return Buffer.concat([body, crypto.createHash('sha256').update(body).digest()]);
}

test('configuration d’exécution : enveloppe v3 ; chaque champ change l’empreinte et invalide le cache (raison runtime)', async () => {
  const { bytes, header } = await marKvCapture(new Engine(), { kind: 'text', text: TEXT });
  assert.equal(marKvPeek(bytes).version, 3);
  assert.equal(header.runtimeFingerprint, computeRuntimeFingerprint(RUNTIME));
  const act = (rt: MARRuntimeConfig) => ({ model: BASE, source: header.source, engine: 'fake', engineVersion: 'b1000', runtimeFingerprint: computeRuntimeFingerprint(rt) });
  assert.equal(marKvDecide(bytes, act(RUNTIME)).use, true);
  const variants: [string, MARRuntimeConfig][] = [
    ['contexte', { ...RUNTIME, contextLength: 8192 }],
    ['RoPE', { ...RUNTIME, ropeScaling: 'linear x2' }],
    ['LoRA', { ...RUNTIME, loras: [{ id: 'style', sha256: sha('lora'), scale: 1 }] }],
    ['format KV', { ...RUNTIME, kvFormat: 'q8_0/q8_0' }],
    ['options', { ...RUNTIME, options: { flashAttn: true } }],
  ];
  for (const [name, rt] of variants) {
    const d = marKvDecide(bytes, act(rt));
    if (d.use) assert.fail(`${name} : le cache ne devrait pas être réinjecté`);
    assert.equal(d.reason, 'runtime', name);
  }
  // l'ordre des LoRA ne change rien ; une configuration incomplète ne se scelle pas
  const a = { id: 'a', sha256: sha('a'), scale: 1 }, b = { id: 'b', sha256: sha('b'), scale: 1 };
  assert.equal(computeRuntimeFingerprint({ ...RUNTIME, loras: [a, b] }), computeRuntimeFingerprint({ ...RUNTIME, loras: [b, a] }));
  assert.throws(() => computeRuntimeFingerprint({ ...RUNTIME, ropeScaling: '' }), /ropeScaling/);
  assert.throws(() => computeRuntimeFingerprint({ ...RUNTIME, contextLength: 0 }), /longueur de contexte/);
  assert.throws(() => marKvEncode({ model: BASE, runtime: { ...RUNTIME, kvFormat: '' }, source: header.source, state: { engine: 'fake', engineVersion: 'b1000', tokens: 1, blob: Buffer.from('x') } }), /kvFormat/);
});

test('enveloppe version 2 : lisible, mais jamais réinjectée (configuration d’exécution inconnue)', () => {
  const blob = Buffer.from('état v2');
  const source = { kind: 'text' as const, sha256: sha(TEXT) };
  const v2 = legacyV2(source, blob);
  assert.equal(marKvPeek(v2).version, 2);
  assert.deepEqual(marKvDecode(v2).blob, blob);
  const d = marKvDecide(v2, { model: BASE, source, engine: 'fake', engineVersion: 'b1000', runtimeFingerprint: computeRuntimeFingerprint(RUNTIME) });
  if (d.use) assert.fail('une enveloppe v2 ne doit jamais être réinjectée');
  assert.equal(d.reason, 'runtime');
  assert.match(d.detail, /version 2/);
});

test('loadState partiel puis erreur : resetState appelé, moteur propre, prefill complet réussi', async () => {
  const { bytes, header } = await marKvCapture(new Engine(), { kind: 'text', text: TEXT });
  const eng = new PartialLoad();
  const r = await marKvResume(eng, bytes, header.source);
  assert.equal(r.used, false); assert.match(r.reason!, /loadState/);
  assert.equal(eng.resets, 1, 'la remise à zéro est appelée après un loadState raté');
  assert.equal(eng.dirty, false);
  const full = await eng.prefill({ kind: 'text', text: 'Un prefill complet après l’échec.' });
  assert.ok(full.tokens > 0);
});

test('remise à zéro impossible : marKvResume lève, le moteur n’est pas réutilisé sans savoir son état', async () => {
  const { bytes, header } = await marKvCapture(new Engine(), { kind: 'text', text: TEXT });
  await assert.rejects(marKvResume(new StuckEngine(), bytes, header.source), (e: unknown) => e instanceof MARKVError && /ne pas poursuivre/.test((e as Error).message));
});

test('import : blob altéré au milieu refusé ; re-scellé, il passe l’import (en-tête, somme finale) mais jamais l’injection', () => {
  const blob = Buffer.alloc(4096, 7);
  const bytes = marKvEncode({ model: BASE, runtime: RUNTIME, source: { kind: 'text', sha256: sha(TEXT) }, state: { engine: 'fake', engineVersion: 'b1000', tokens: 9, blob } });
  const hl = bytes.readUInt32BE(8);
  const flipped = Buffer.from(bytes); flipped[12 + hl + 2048] ^= 1;
  assert.throws(() => marKvPeek(flipped), MARKVError, 'import : la somme finale refuse');
  // Un faussaire refait la somme finale (elle n'est pas une signature) : l'import passe, l'injection non.
  const resealed = Buffer.from(flipped);
  resealed.set(crypto.createHash('sha256').update(resealed.subarray(0, -32)).digest(), resealed.length - 32);
  const header = marKvPeek(resealed);
  assert.equal(header.tokens, 9);
  const d = marKvDecide(resealed, { model: BASE, source: header.source, engine: 'fake', engineVersion: 'b1000', runtimeFingerprint: computeRuntimeFingerprint(RUNTIME) });
  if (d.use) assert.fail('blob altéré réinjecté');
  assert.equal(d.reason, 'corrupt');
});

test('média référencé mais non embarqué : cache accepté avec avertissement, noté à l’import, jamais réinjecté', async () => {
  const data = Buffer.from([1, 2, 3, 4, 5]);
  const media = new MARMediaStore(fs.mkdtempSync(path.join(os.tmpdir(), 'mar-media-')));
  const ref = media.put(data, { mime: 'image/png', name: 'a.png' });
  assert.equal(ref.sha256, sha(data));
  const store = new MARContentStore();
  const agent = new MARAgent({ onSeal: store.onSeal });
  marSyncTab(agent, store, 'default');
  agent.addMessage('default', marMediaMessage('assistant', 'voici', [ref]));
  agent.createMemoryCheckpoint('default', 'image');
  const { bytes } = await marKvCapture(new Engine(), { kind: 'media', data });
  assert.equal(marKvPeek(bytes).source.sha256, ref.sha256, 'la source du cache est le média scellé');
  const out = await marExportFile(store, { sessions: 'all', media, includeMedia: false, kvCaches: [bytes], kvEmbed: true });
  assert.equal(out.manifest.media[0].included, false);
  assert.equal(out.kvWarnings.length, 1); assert.match(out.kvWarnings[0], /non embarqué/);
  const read = marReadFile(out.bytes);
  assert.equal(read.kvFiles.size, 0, 'jamais réinjecté');
  assert.equal(read.kvNotes.length, 1); assert.ok(read.kvNotes[0].includes(ref.sha256));
  const kvDir = new MARKVStore(fs.mkdtempSync(path.join(os.tmpdir(), 'kv-media-')));
  const rep = await marImportFile(out.bytes, { store: new MARContentStore(), kv: kvDir });
  assert.equal(rep.kv.stored, 0); assert.equal(kvDir.list().length, 0); assert.equal(rep.kv.notes.length, 1);
  assert.equal(marVerifyFile(out.bytes).ok, true, 'le fichier reste intègre');
});

test('MARLlamaCpp : contexte lu sur le serveur, déclaration contradictoire refusée, remise à zéro du slot (erase)', async () => {
  const calls: string[] = [];
  let eraseStatus = 200;
  const srv = http.createServer((req, res) => {
    calls.push(req.url!);
    res.setHeader('content-type', 'application/json');
    if (req.url === '/props') { res.end(JSON.stringify({ chat_template: BASE.chatTemplate, build_info: 'b1', default_generation_settings: { n_ctx: 4096 } })); return; }
    if (req.url!.endsWith('action=erase')) { res.statusCode = eraseStatus; res.end('{}'); return; }
    res.statusCode = 404; res.end('{}');
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  try {
    const slotPath = fs.mkdtempSync(path.join(os.tmpdir(), 'slots-rt-'));
    const ok = new MARLlamaCpp({ baseUrl: url, slotPath, weightsSha256: BASE.weightsSha256, system: BASE.prefix, loras: [{ id: 'style', sha256: sha('lora'), scale: 0.5 }] });
    const rt = await ok.runtimeConfig();
    assert.equal(rt.contextLength, 4096); assert.equal(rt.ropeScaling, 'none'); assert.equal(rt.kvFormat, 'f16/f16');
    assert.deepEqual(rt.loras, [{ id: 'style', sha256: sha('lora'), scale: 0.5 }]);
    await assert.rejects(new MARLlamaCpp({ baseUrl: url, slotPath, contextLength: 2048 }).runtimeConfig(), /différente de celle du serveur/);
    await ok.resetState();
    assert.ok(calls.includes('/slots/0?action=erase'));
    eraseStatus = 500;
    await assert.rejects(ok.resetState(), /HTTP 500/);
  } finally { srv.close(); }
});
