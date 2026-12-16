/**
 * Dialectes du proxy MAR : la même mémoire, trois langages d'API.
 *
 *   openai     POST /v1/chat/completions        (OpenAI, Ollama /v1, vLLM, OpenRouter, Gemini en mode compatible OpenAI...)
 *   anthropic  POST /v1/messages                (API Anthropic native : `system` au niveau supérieur, blocs typés, cache_control)
 *   gemini     POST /v1beta/models/<m>:generateContent | :streamGenerateContent   (API Gemini native : `contents`, `systemInstruction`)
 *
 * Un dialecte sait : découper la requête (système / historique que MAR remplace / tour courant du client, transmis intact),
 * reconstruire le corps amont avec le contexte MAR, et lire la réponse (JSON ou flux) pour en extraire le texte final à sceller et les
 * appels d'outils. Tout ce qu'il ne comprend pas passe tel quel.
 */
import type { MARContextMessage } from './rag.js';

export type MARDialectId = 'openai' | 'anthropic' | 'gemini';
export type Obj = Record<string, unknown>;

export interface MARTurnPlan {
  /** Prompt système du client sous la forme propre au dialecte (pour l'audit). */
  system: unknown;
  /** Tour courant du client : du dernier message utilisateur à la fin, transmis intact. */
  tail: unknown[];
  userText: string;
  userAttachments: string[];
  /** Tokens (estimation) déjà pris par le système, le tour courant et les outils : retirés de la fenêtre. */
  reserved: number;
  /** Données propres au dialecte, rendues à `build`. */
  keep: unknown;
}
export type MARAnalysis = { reason: string } | MARTurnPlan;

export interface MARStreamResult { answer: string; finished: boolean; failed: boolean; toolCalls: unknown[]; stopReason?: string }
export interface MARStreamTap { feed(chunk: Uint8Array): void; end(): MARStreamResult }
export interface MARParsedResponse { answer?: string; toolCalls: unknown[] }

export interface MARBuildOptions { cacheControl: boolean }
export interface MARDialect {
  readonly id: MARDialectId;
  analyze(body: Obj, nonTextHistory: 'passthrough' | 'drop'): MARAnalysis;
  /** Corps amont : le contexte MAR (`context`, déjà normalisé) remplace l'historique du client. `stableCount` = messages du préfixe stable. */
  build(body: Obj, plan: MARTurnPlan, context: MARContextMessage[], stableCount: number, o: MARBuildOptions): Obj;
  parse(buf: Buffer): MARParsedResponse;
  tap(): MARStreamTap;
  /** Le premier message envoyé doit-il venir de l'utilisateur ? (Anthropic, Gemini : oui.) */
  readonly firstMustBeUser: boolean;
}

const IMAGE_TOKENS = 800;
const tok = (s: string): number => Math.ceil(Buffer.byteLength(s, 'utf8') / 4);
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const jtok = (v: unknown): number => tok(JSON.stringify(v));

/** Lignes d'un flux d'octets, sans tampon côté client : le proxy relaie les octets d'abord, ceci n'en lit qu'une copie. */
abstract class LineTap implements MARStreamTap {
  private readonly dec = new TextDecoder();
  private buf = '';
  protected raw = '';
  protected sawData = false;
  protected rawLimit = 16 * 2 ** 20;
  protected parserOverflow = false;
  private seenBytes = 0;
  public feed(chunk: Uint8Array): void {
    if (this.parserOverflow) return;
    this.seenBytes += chunk.byteLength;
    // Le flux original continue vers le client ; seule la copie d'analyse est bornée.
    // Au-delà, on renonce au scellement plutôt que de risquer une croissance mémoire illimitée.
    if (this.seenBytes > this.rawLimit) { this.parserOverflow = true; this.buf = ''; this.raw = ''; return; }
    const t = this.dec.decode(chunk, { stream: true });
    if (this.raw.length < this.rawLimit && (this.raw !== '' || t.trimStart().startsWith('['))) this.raw += t;
    this.buf += t;
    let nl: number;
    while ((nl = this.buf.indexOf('\n')) >= 0) { this.line(this.buf.slice(0, nl).replace(/\r$/, '')); this.buf = this.buf.slice(nl + 1); }
  }
  protected abstract line(l: string): void;
  protected abstract result(): MARStreamResult;
  public end(): MARStreamResult { if (!this.parserOverflow && this.buf) this.line(this.buf.replace(/\r$/, '')); this.buf = ''; const r = this.result(); return this.parserOverflow ? { ...r, failed: true } : r; }
}

// ================================================================== OpenAI ==============================================
function openaiParts(content: unknown): { text: string; other: string[]; valid: boolean } {
  if (typeof content === 'string') return { text: content, other: [], valid: true };
  if (!Array.isArray(content)) return { text: '', other: [], valid: content === null || content === undefined };
  const texts: string[] = []; const other: string[] = [];
  for (const p of content) { const part = p as { type?: unknown; text?: unknown }; if (part?.type === 'text' && typeof part.text === 'string') texts.push(part.text); else other.push(typeof part?.type === 'string' ? part.type : 'inconnu'); }
  return { text: texts.join('\n'), other, valid: true };
}
function openaiTokens(m: Obj): number {
  const c = openaiParts(m.content);
  let n = tok(c.text) + c.other.length * IMAGE_TOKENS + 4;
  for (const k of ['tool_calls', 'function_call']) if (m[k] !== undefined) n += jtok(m[k]);
  return n;
}
function openaiMark(m: Obj): Obj {
  const mark = { type: 'ephemeral' };
  if (typeof m.content === 'string') return { ...m, content: [{ type: 'text', text: m.content, cache_control: mark }] };
  if (Array.isArray(m.content) && m.content.length > 0) { const parts = m.content.slice(); parts[parts.length - 1] = { ...(parts[parts.length - 1] as object), cache_control: mark }; return { ...m, content: parts }; }
  return m;
}

class OpenAITap extends LineTap {
  private answer = ''; private finished = false; private failed = false; private stop: string | undefined;
  private calls: { id?: string; type?: string; function: { name: string; arguments: string } }[] = []; private legacy = false;
  protected line(line: string): void {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (data === '[DONE]') { this.finished = true; return; }
    try {
      const j = JSON.parse(data) as { error?: unknown; choices?: { delta?: { content?: unknown; tool_calls?: { index?: number; id?: string; type?: string; function?: { name?: string; arguments?: string } }[]; function_call?: { name?: string; arguments?: string } }; finish_reason?: unknown }[] };
      if (j.error !== undefined) this.failed = true;
      const c = j.choices?.[0];
      if (typeof c?.delta?.content === 'string') this.answer += c.delta.content;
      for (const t of c?.delta?.tool_calls ?? []) {
        const i = t.index ?? 0; const e = (this.calls[i] ??= { function: { name: '', arguments: '' } });
        if (t.id) e.id = t.id; if (t.type) e.type = t.type;
        if (t.function?.name) e.function.name += t.function.name; if (t.function?.arguments) e.function.arguments += t.function.arguments;
      }
      if (c?.delta?.function_call) { this.legacy = true; const e = (this.calls[0] ??= { function: { name: '', arguments: '' } }); if (c.delta.function_call.name) e.function.name += c.delta.function_call.name; if (c.delta.function_call.arguments) e.function.arguments += c.delta.function_call.arguments; }
      if (c?.finish_reason === 'tool_calls' || c?.finish_reason === 'function_call') { this.finished = true; this.stop = String(c.finish_reason); this.legacy ||= this.calls.length === 0; }
      if (c?.finish_reason === 'stop' || c?.finish_reason === 'length') { this.finished = true; this.stop = String(c.finish_reason); }
    } catch { /* ligne non JSON : relayée sans être interprétée */ }
  }
  protected result(): MARStreamResult { return { answer: this.answer, finished: this.finished, failed: this.failed, toolCalls: this.calls.filter(Boolean), stopReason: this.stop }; }
}

export const openaiDialect: MARDialect = {
  id: 'openai', firstMustBeUser: false,
  analyze(body, nonTextHistory) {
    const msgs = body.messages;
    if (!Array.isArray(msgs) || msgs.length === 0) return { reason: 'messages absents' };
    if (msgs.some((m) => !isObj(m) || typeof m.role !== 'string')) return { reason: 'messages mal formés' };
    if (body.n !== undefined && body.n !== 1) return { reason: 'n > 1 : plusieurs réponses, rien à sceller' };
    const all = msgs as Obj[];
    let u = -1;
    for (let i = all.length - 1; i >= 0; i--) if (all[i].role === 'user') { u = i; break; }
    if (u < 0) return { reason: 'aucun message utilisateur' };
    const user = openaiParts(all[u].content);
    if (!user.valid || user.text.trim() === '') return { reason: 'message utilisateur sans texte' };
    const systems: Obj[] = [];
    for (const m of all.slice(0, u)) {
      if (m.role === 'system' || m.role === 'developer') { systems.push(m); continue; }
      if (nonTextHistory === 'drop') continue;
      const c = openaiParts(m.content);
      const plain = (m.role === 'user' || m.role === 'assistant') && c.valid && c.other.length === 0 && m.tool_calls === undefined && m.function_call === undefined;
      if (!plain) return { reason: "historique avec images ou appels d'outils : transmis intact, sans mémoire" };
    }
    const tail = all.slice(u);
    let reserved = systems.reduce((n, m) => n + openaiTokens(m), 0) + tail.reduce((n, m) => n + openaiTokens(m), 0);
    for (const k of ['tools', 'functions', 'tool_choice', 'function_call', 'response_format']) if (body[k] !== undefined) reserved += jtok(body[k]);
    return { system: systems.length ? systems : null, tail, userText: user.text, userAttachments: [...new Set(user.other)], reserved, keep: systems };
  },
  build(body, plan, context, stableCount, o) {
    const systems = plan.keep as Obj[];
    let out: Obj[] = [...systems, ...context.map((m) => ({ ...m })), ...(plan.tail as Obj[])];
    if (o.cacheControl) { const at = systems.length + stableCount - 1; if (at >= 0) out = out.map((m, i) => (i === at ? openaiMark(m) : m)); }
    return { ...body, messages: out };
  },
  parse(buf) {
    const j = JSON.parse(buf.toString('utf8')) as { choices?: { message?: { content?: unknown; tool_calls?: unknown; function_call?: unknown } }[] };
    const msg = j.choices?.[0]?.message;
    const calls = [...(Array.isArray(msg?.tool_calls) ? (msg!.tool_calls as unknown[]) : []), ...(msg?.function_call !== undefined ? [msg.function_call] : [])];
    if (j.choices?.length === 1 && typeof msg?.content === 'string' && msg.content !== '' && calls.length === 0) return { answer: msg.content, toolCalls: [] };
    return { toolCalls: calls };
  },
  tap: () => new OpenAITap()
};

// ================================================================== Anthropic ===========================================
const SEALABLE_ANTHROPIC = new Set(['end_turn', 'max_tokens', 'stop_sequence']);
function anthropicBlocks(content: unknown): { text: string; other: string[]; plain: boolean; hasToolResult: boolean } {
  if (typeof content === 'string') return { text: content, other: [], plain: true, hasToolResult: false };
  if (!Array.isArray(content)) return { text: '', other: [], plain: false, hasToolResult: false };
  const texts: string[] = []; const other: string[] = []; let hasToolResult = false;
  for (const b of content) {
    if (isObj(b) && b.type === 'text' && typeof b.text === 'string') texts.push(b.text);
    else { const t = isObj(b) && typeof b.type === 'string' ? b.type : 'inconnu'; other.push(t); if (t === 'tool_result') hasToolResult = true; }
  }
  return { text: texts.join('\n'), other, plain: other.length === 0, hasToolResult };
}
const countCacheMarks = (v: unknown): number => (Array.isArray(v) ? v.reduce<number>((n, x) => n + countCacheMarks(x), 0) : isObj(v) ? (v.cache_control !== undefined ? 1 : 0) + Object.values(v).reduce<number>((n, x) => n + countCacheMarks(x), 0) : 0);

class AnthropicTap extends LineTap {
  private answer = ''; private finished = false; private failed = false; private stop: string | undefined;
  private blocks = new Map<number, { kind: string; call?: { type: string; id?: unknown; name?: unknown; input: string } }>(); private calls: { type: string; id?: unknown; name?: unknown; input: string }[] = [];
  protected line(line: string): void {
    if (!line.startsWith('data:')) return;
    try {
      const j = JSON.parse(line.slice(5).trim()) as { type?: string; index?: number; content_block?: { type?: string; id?: unknown; name?: unknown }; delta?: { type?: string; text?: string; partial_json?: string; stop_reason?: string } };
      switch (j.type) {
        case 'content_block_start': {
          const t = j.content_block?.type ?? '';
          if (t === 'tool_use' || t === 'server_tool_use') { const call = { type: t, id: j.content_block?.id, name: j.content_block?.name, input: '' }; this.calls.push(call); this.blocks.set(j.index ?? 0, { kind: t, call }); } else this.blocks.set(j.index ?? 0, { kind: t });
          break;
        }
        case 'content_block_delta': {
          const b = this.blocks.get(j.index ?? 0);
          if (j.delta?.type === 'text_delta' && typeof j.delta.text === 'string' && (b === undefined || b.kind === 'text')) this.answer += j.delta.text;
          else if (j.delta?.type === 'input_json_delta' && b?.call && typeof j.delta.partial_json === 'string') b.call.input += j.delta.partial_json;
          break;
        }
        case 'message_delta': if (j.delta?.stop_reason) this.stop = j.delta.stop_reason; break;
        case 'message_stop': this.finished = true; break;
        case 'error': this.failed = true; break;
      }
    } catch { /* ligne non JSON */ }
  }
  protected result(): MARStreamResult { return { answer: this.answer, finished: this.finished, failed: this.failed || (this.finished && this.stop !== undefined && !SEALABLE_ANTHROPIC.has(this.stop) && this.calls.length === 0), toolCalls: this.calls, stopReason: this.stop }; }
}

export const anthropicDialect: MARDialect = {
  id: 'anthropic', firstMustBeUser: true,
  analyze(body, nonTextHistory) {
    const msgs = body.messages;
    if (!Array.isArray(msgs) || msgs.length === 0) return { reason: 'messages absents' };
    if (msgs.some((m) => !isObj(m) || (m.role !== 'user' && m.role !== 'assistant'))) return { reason: 'messages mal formés' };
    const all = msgs as Obj[];
    // début du tour courant : dernier message utilisateur qui n'est pas un résultat d'outil (les tool_result sont dans des messages « user »)
    let u = -1;
    for (let i = all.length - 1; i >= 0; i--) if (all[i].role === 'user' && !anthropicBlocks(all[i].content).hasToolResult) { u = i; break; }
    if (u < 0) return { reason: "aucun message utilisateur (que des résultats d'outils)" };
    const user = anthropicBlocks(all[u].content);
    if (user.text.trim() === '') return { reason: 'message utilisateur sans texte' };
    for (const m of all.slice(0, u)) {
      if (nonTextHistory === 'drop') continue;
      if (!anthropicBlocks(m.content).plain) return { reason: "historique avec images, appels d'outils ou réflexion : transmis intact, sans mémoire" };
    }
    const tail = all.slice(u);
    let reserved = body.system === undefined ? 0 : jtok(body.system);
    for (const m of tail) { const b = anthropicBlocks(m.content); reserved += tok(b.text) + b.other.length * IMAGE_TOKENS + 4; if (Array.isArray(m.content)) for (const x of m.content) if (isObj(x) && x.type !== 'text' && x.type !== 'image' && x.type !== 'document') reserved += jtok(x) - 0; }
    for (const k of ['tools', 'tool_choice', 'thinking']) if (body[k] !== undefined) reserved += jtok(body[k]);
    return { system: body.system ?? null, tail, userText: user.text, userAttachments: [...new Set(user.other)], reserved, keep: null };
  },
  build(body, plan, context, stableCount, o) {
    let system = body.system;
    const messages: Obj[] = context.map((m) => ({ role: m.role, content: [{ type: 'text', text: m.content }] }));
    // Anthropic accepte 4 points de cache au plus : on n'en ajoute que s'il en reste, et jamais dans la partie variable.
    if (o.cacheControl && countCacheMarks([body.system, body.tools, plan.tail]) < 4) {
      const mark = { type: 'ephemeral' };
      if (stableCount > 0) { const b = (messages[stableCount - 1].content as Obj[])[0]; b.cache_control = mark; }
      else if (typeof system === 'string' && system !== '') system = [{ type: 'text', text: system, cache_control: mark }];
      else if (Array.isArray(system) && system.length > 0) {
        const arr: unknown[] = system; const last = arr[arr.length - 1];
        if (isObj(last) && last.cache_control === undefined) system = arr.map((b, i) => (i === arr.length - 1 ? { ...(b as Obj), cache_control: mark } : b));
      }
    }
    const out: Obj = { ...body, messages: [...messages, ...(plan.tail as Obj[])] };
    if (system !== undefined) out.system = system;
    return out;
  },
  parse(buf) {
    const j = JSON.parse(buf.toString('utf8')) as { content?: unknown; stop_reason?: string; type?: string };
    if (!Array.isArray(j.content)) return { toolCalls: [] };
    const calls = j.content.filter((b) => isObj(b) && (b.type === 'tool_use' || b.type === 'server_tool_use'));
    const text = j.content.filter((b) => isObj(b) && b.type === 'text' && typeof b.text === 'string').map((b) => (b as Obj).text as string).join('');
    if (calls.length === 0 && text !== '' && j.stop_reason !== undefined && SEALABLE_ANTHROPIC.has(j.stop_reason)) return { answer: text, toolCalls: [] };
    return { toolCalls: calls };
  },
  tap: () => new AnthropicTap()
};

// ================================================================== Gemini ==============================================
const pick = (o: Obj, a: string, b: string): unknown => o[a] ?? o[b];
function geminiParts(parts: unknown): { text: string; other: string[]; plain: boolean; hasResponse: boolean } {
  if (!Array.isArray(parts)) return { text: '', other: [], plain: false, hasResponse: false };
  const texts: string[] = []; const other: string[] = []; let hasResponse = false; let plain = true;
  for (const p of parts) {
    if (!isObj(p)) { plain = false; other.push('inconnu'); continue; }
    if (typeof p.text === 'string' && p.thought !== true && p.thoughtSignature === undefined && p.thought_signature === undefined) texts.push(p.text);
    else {
      plain = false; const k = Object.keys(p).find((x) => x !== 'text' && x !== 'thought') ?? (p.thought === true ? 'thought' : 'inconnu'); other.push(k);
      if (pick(p, 'functionResponse', 'function_response') !== undefined) hasResponse = true;
    }
  }
  return { text: texts.join('\n'), other, plain, hasResponse };
}
const geminiRole = (c: Obj): string => (typeof c.role === 'string' ? c.role : 'user');

class GeminiTap extends LineTap {
  private answer = ''; private finished = false; private failed = false; private stop: string | undefined; private calls: unknown[] = [];
  private handle(j: unknown): void {
    if (!isObj(j)) return;
    if (j.error !== undefined) { this.failed = true; return; }
    const pf = j.promptFeedback; if (isObj(pf) && pf.blockReason !== undefined) this.failed = true;
    const cand = Array.isArray(j.candidates) ? j.candidates[0] : undefined;
    if (!isObj(cand)) return;
    const content = cand.content;
    if (isObj(content) && Array.isArray(content.parts)) for (const p of content.parts) {
      if (!isObj(p)) continue;
      const fc = pick(p, 'functionCall', 'function_call');
      if (fc !== undefined) this.calls.push(fc);
      else if (typeof p.text === 'string' && p.thought !== true) this.answer += p.text;
    }
    const fr = pick(cand, 'finishReason', 'finish_reason');
    if (typeof fr === 'string' && fr !== 'FINISH_REASON_UNSPECIFIED') { this.stop = fr; this.finished = true; if (fr !== 'STOP' && fr !== 'MAX_TOKENS') this.failed = true; }
  }
  protected line(l: string): void {
    if (!l.startsWith('data:')) return;
    this.sawData = true;
    try { this.handle(JSON.parse(l.slice(5).trim())); } catch { /* non JSON */ }
  }
  protected result(): MARStreamResult {
    if (!this.sawData && this.raw.trimStart().startsWith('[')) { try { const arr = JSON.parse(this.raw) as unknown[]; for (const x of arr) this.handle(x); } catch { this.failed = true; } }
    return { answer: this.answer, finished: this.finished, failed: this.failed, toolCalls: this.calls, stopReason: this.stop };
  }
}

export const geminiDialect: MARDialect = {
  id: 'gemini', firstMustBeUser: true,
  analyze(body, nonTextHistory) {
    const contents = body.contents;
    if (!Array.isArray(contents) || contents.length === 0) return { reason: 'contents absents' };
    if (contents.some((c) => !isObj(c) || !Array.isArray(c.parts))) return { reason: 'contents mal formés' };
    if (body.cachedContent !== undefined || body.cached_content !== undefined) return { reason: 'cachedContent : le cache explicite de Gemini contient déjà un historique, transmis intact' };
    const gc = pick(body, 'generationConfig', 'generation_config');
    if (isObj(gc) && typeof (gc.candidateCount ?? gc.candidate_count) === 'number' && (gc.candidateCount ?? gc.candidate_count) !== 1) return { reason: 'candidateCount > 1 : plusieurs réponses, rien à sceller' };
    const all = contents as Obj[];
    let u = -1;
    for (let i = all.length - 1; i >= 0; i--) if (geminiRole(all[i]) === 'user' && !geminiParts(all[i].parts).hasResponse) { u = i; break; }
    if (u < 0) return { reason: "aucun message utilisateur (que des résultats de fonctions)" };
    const user = geminiParts(all[u].parts);
    if (user.text.trim() === '') return { reason: 'message utilisateur sans texte' };
    for (const c of all.slice(0, u)) {
      if (nonTextHistory === 'drop') continue;
      const r = geminiRole(c);
      if ((r !== 'user' && r !== 'model') || !geminiParts(c.parts).plain) return { reason: "historique avec pièces jointes, appels de fonctions ou réflexion : transmis intact, sans mémoire" };
    }
    const tail = all.slice(u);
    const sys = pick(body, 'systemInstruction', 'system_instruction');
    let reserved = sys === undefined ? 0 : jtok(sys);
    for (const c of tail) { const p = geminiParts(c.parts); reserved += tok(p.text) + p.other.length * IMAGE_TOKENS + 4; }
    for (const k of ['tools', 'toolConfig', 'tool_config']) if (body[k] !== undefined) reserved += jtok(body[k]);
    return { system: sys ?? null, tail, userText: user.text, userAttachments: [...new Set(user.other)], reserved, keep: null };
  },
  build(body, plan, context) {
    // Gemini : rôles « user » / « model ». Des messages consécutifs de même rôle sont fusionnés en un seul contenu à plusieurs parties.
    const merged: Obj[] = [];
    for (const m of context) {
      const role = m.role === 'assistant' ? 'model' : 'user';
      const last = merged[merged.length - 1];
      if (last && last.role === role) (last.parts as Obj[]).push({ text: m.content }); else merged.push({ role, parts: [{ text: m.content }] });
    }
    return { ...body, contents: [...merged, ...(plan.tail as Obj[])] };
  },
  parse(buf) {
    const j = JSON.parse(buf.toString('utf8')) as unknown;
    const t = new GeminiTap(); t.feed(new TextEncoder().encode('data: ' + JSON.stringify(j) + '\n'));
    const r = t.end();
    if (r.toolCalls.length === 0 && r.answer !== '' && !r.failed && r.finished) return { answer: r.answer, toolCalls: [] };
    return { toolCalls: r.toolCalls };
  },
  tap: () => new GeminiTap()
};

export const MAR_DIALECTS: Record<MARDialectId, MARDialect> = { openai: openaiDialect, anthropic: anthropicDialect, gemini: geminiDialect };
