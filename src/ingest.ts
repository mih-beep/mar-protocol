/**
 * Ingestion de documents : un fichier (TXT, MD ou PDF basique) est découpé en passages, chaque passage est scellé dans
 * le store (empreinte par passage, racine de Merkle par lot, chaîne de checkpoints) et devient citable par un RAG.
 *
 * Les documents vivent dans un onglet « bibliothèque » (par défaut `lib-default`), séparé des conversations : un agent ne peut
 * citer que sa propre conversation et les bibliothèques qu'on lui déclare (`libraries`), ce qui isole les mémoires.
 *
 * Ce que ça garantit : le texte qu'un RAG ramène est bien celui qui a été extrait du fichier au moment de l'ingestion, intact
 * depuis (empreinte SHA-256 du fichier gardée avec chaque passage). Ce que ça ne garantit pas : la qualité de l'extraction.
 *
 * PDF : extraction basique et sans dépendance. Elle lit les flux de texte bruts ou compressés (Flate, ASCII85), avec des
 * polices à encodage simple (Latin-1/WinAnsi). Filtres pris en charge : Flate, ASCII85, ASCIIHex. Les PDF scannés (images), à polices encodées (CID/ToUnicode), chiffrés ou à
 * flux d'objets compressés ne sont pas lisibles : l'ingestion échoue avec un message clair plutôt que d'enregistrer du bruit.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import * as crypto from 'node:crypto';
import { MARAgent } from './adapters/mar-agent.js';
import { marSyncTab, parentKeyOf, type MARStore } from './store.js';
import type { MARDocSource } from './rag.js';

export class MARIngestError extends Error {
  constructor(message: string) {
    super(`[MAR-Ingest] ${message}`);
    this.name = 'MARIngestError';
  }
}

export const MAR_DEFAULT_LIBRARY = 'lib-default';
const LIBRARY_RE = /^[A-Za-z0-9_-]{1,64}$/;
const tokens = (s: string): number => Math.ceil(Buffer.byteLength(s, 'utf8') / 4);

// ---------------------------------------------------------------------------------------------
// Découpage
// ---------------------------------------------------------------------------------------------

/** Coupe dure par octets UTF-8 (jamais au milieu d'un caractère) : chaque morceau fait au plus `maxTokens` tokens estimés. */
function splitHard(text: string, maxTokens: number): string[] {
  const maxBytes = Math.max(16, maxTokens * 4);
  const out: string[] = [];
  let current = '';
  let bytes = 0;
  for (const ch of text) { // itère par point de code : une paire de substitution reste entière
    const n = Buffer.byteLength(ch, 'utf8');
    if (bytes + n > maxBytes) { out.push(current); current = ''; bytes = 0; }
    current += ch;
    bytes += n;
  }
  if (current) out.push(current);
  return out;
}

/**
 * Découpe un texte en passages d'au plus `maxTokens` tokens estimés (octets / 4), en respectant d'abord les paragraphes,
 * puis les phrases, puis, en dernier recours, des coupes dures. Aucun texte n'est perdu ni dupliqué.
 */
export function marChunkText(text: string, maxTokens = 300): string[] {
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 16) throw new MARIngestError('chunkTokens doit être un entier >= 16');
  const normalized = text.replace(/\r\n?/g, '\n').replace(/\u0000/g, '');
  const pieces: string[] = [];
  for (const para of normalized.split(/\n{2,}/)) {
    const p = para.trim();
    if (!p) continue;
    if (tokens(p) <= maxTokens) { pieces.push(p); continue; }
    for (const sentence of p.split(/(?<=[.!?…])\s+|\n/)) {
      const s = sentence.trim();
      if (!s) continue;
      if (tokens(s) <= maxTokens) pieces.push(s); else pieces.push(...splitHard(s, maxTokens));
    }
  }
  const chunks: string[] = [];
  let current = '';
  for (const piece of pieces) {
    const joined = current ? `${current}\n\n${piece}` : piece;
    if (current && tokens(joined) > maxTokens) { chunks.push(current); current = piece; } else current = joined;
  }
  if (current) chunks.push(current);
  return chunks;
}

// ---------------------------------------------------------------------------------------------
// PDF basique
// ---------------------------------------------------------------------------------------------

function pdfLiteral(s: string, start: number): { value: string; end: number } {
  let depth = 1;
  let out = '';
  let i = start + 1;
  while (i < s.length && depth > 0) {
    const c = s[i];
    if (c === '\\') {
      const n = s[i + 1];
      const simple: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '(': '(', ')': ')', '\\': '\\' };
      if (n in simple) { out += simple[n]; i += 2; }
      else if (n >= '0' && n <= '7') {
        let oct = n; let j = i + 2;
        while (oct.length < 3 && s[j] >= '0' && s[j] <= '7') oct += s[j++];
        out += String.fromCharCode(parseInt(oct, 8) & 0xff); i = j;
      } else if (n === '\n') i += 2;
      else if (n === '\r') i += s[i + 2] === '\n' ? 3 : 2;
      else { out += n ?? ''; i += 2; }
    } else if (c === '(') { depth++; out += c; i++; }
    else if (c === ')') { depth--; if (depth > 0) out += c; i++; }
    else { out += c; i++; }
  }
  return { value: out, end: i };
}

const readable = (s: string): boolean => {
  if (!s) return false;
  let ok = 0;
  for (const ch of s) { const c = ch.charCodeAt(0); if (c === 9 || c === 10 || c === 13 || (c >= 32 && c !== 127 && !(c >= 128 && c < 160))) ok++; }
  return ok / s.length >= 0.9;
};

function pdfContentText(content: string): string {
  const out: string[] = [];
  let line = '';
  const flush = () => { if (line.trim()) out.push(line.trim()); line = ''; };
  const strings: string[] = [];
  let i = 0;
  while (i < content.length) {
    const c = content[i];
    if (c === '(') { const r = pdfLiteral(content, i); strings.push(r.value); i = r.end; continue; }
    if (c === '<' && content[i + 1] !== '<') {
      const close = content.indexOf('>', i);
      const hex = content.slice(i + 1, close).replace(/\s+/g, '');
      if (close > 0 && /^[0-9a-fA-F]*$/.test(hex) && hex.length % 2 === 0) {
        const decoded = Buffer.from(hex, 'hex').toString('latin1');
        strings.push(readable(decoded) && !decoded.includes('\u0000') ? decoded : '');
        i = close + 1; continue;
      }
    }
    if (c === '[' || c === ']' || /\s/.test(c)) { i++; continue; }
    if (c === '%') { i = content.indexOf('\n', i) < 0 ? content.length : content.indexOf('\n', i); continue; }
    // opérande ou opérateur
    let j = i;
    while (j < content.length && !/[\s()<>[\]/%]/.test(content[j])) j++;
    if (j === i) { i++; continue; }
    const tok = content.slice(i, j);
    i = j;
    if (tok === 'Tj' || tok === 'TJ' || tok === "'" || tok === '"') {
      if (tok === "'" || tok === '"') flush();
      line += strings.join('');
      strings.length = 0;
    } else if (tok === 'T*' || tok === 'Td' || tok === 'TD' || tok === 'ET') { flush(); strings.length = 0; }
    else if (/^-?\d*\.?\d+$/.test(tok) && Number(tok) < -250 && strings.length > 0) strings.push(' '); // grand écart dans un TJ : espace
  }
  flush();
  return out.join('\n');
}

function ascii85(input: Buffer): Buffer {
  let s = input.toString('latin1');
  const end = s.indexOf('~>');
  if (end >= 0) s = s.slice(0, end);
  s = s.replace(/^\s*<~/, '').replace(/\s+/g, '');
  const out: number[] = [];
  let group: number[] = [];
  const flush = (n: number) => {
    let v = 0;
    for (let k = 0; k < 5; k++) v = v * 85 + (group[k] ?? 84);
    const bytes = [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
    out.push(...bytes.slice(0, n));
  };
  for (const ch of s) {
    if (ch === 'z' && group.length === 0) { out.push(0, 0, 0, 0); continue; }
    const c = ch.charCodeAt(0) - 33;
    if (c < 0 || c > 84) throw new Error('ASCII85 invalide');
    group.push(c);
    if (group.length === 5) { flush(4); group = []; }
  }
  if (group.length > 1) flush(group.length - 1);
  return Buffer.from(out);
}

/** Applique les filtres d'un flux dans l'ordre déclaré ; undefined si l'un d'eux n'est pas pris en charge. */
function decodeStream(dict: string, data: Buffer): Buffer | undefined {
  const m = /\/Filter\s*(\[[^\]]*\]|\/\w+)/.exec(dict);
  if (!m) return data;
  const filters = [...m[1].matchAll(/\/(\w+)/g)].map((x) => x[1]);
  let cur = data;
  try {
    for (const f of filters) {
      if (f === 'FlateDecode' || f === 'Fl') cur = zlib.inflateSync(cur);
      else if (f === 'ASCII85Decode' || f === 'A85') cur = ascii85(cur);
      else if (f === 'ASCIIHexDecode' || f === 'AHx') cur = Buffer.from(cur.toString('latin1').replace(/>.*$/s, '').replace(/\s+/g, ''), 'hex');
      else return undefined;
    }
  } catch {
    return undefined;
  }
  return cur;
}

/** Texte d'un PDF « simple ». Lève MARIngestError si rien d'exploitable n'est trouvé. */
export function marExtractPdfText(buffer: Buffer): string {
  const raw = buffer.toString('latin1');
  if (!raw.startsWith('%PDF-')) throw new MARIngestError("ce fichier n'est pas un PDF");
  if (/\/Encrypt\b/.test(raw)) throw new MARIngestError('PDF chiffré : non pris en charge');
  const pages: string[] = [];
  let pos = 0;
  while (true) {
    const kw = raw.indexOf('stream', pos);
    if (kw < 0) break;
    pos = kw + 6;
    if (raw.startsWith('end', kw - 3)) continue; // « endstream »
    let start = kw + 6;
    if (raw[start] === '\r') start++;
    if (raw[start] === '\n') start++;
    const end = raw.indexOf('endstream', start);
    if (end < 0) break;
    pos = end + 9;
    const dict = raw.slice(Math.max(0, raw.lastIndexOf('obj', kw)), kw);
    if (/\/Subtype\s*\/Image|\/FontFile|\/Type\s*\/XRef|\/Type\s*\/ObjStm/.test(dict)) continue;
    const data = decodeStream(dict, buffer.subarray(start, end));
    if (!data) continue; // filtre non pris en charge (LZW, DCT, JBIG2...) ou flux illisible
    const content = data.toString('latin1');
    if (!/\bBT\b/.test(content) || !/\bET\b/.test(content)) continue;
    const text = new TextDecoder('windows-1252').decode(Buffer.from(pdfContentText(content), 'latin1')); // WinAnsi : œ, €, guillemets...
    if (text.trim()) pages.push(text);
  }
  const text = pages.join('\n\n').trim();
  if (!text) throw new MARIngestError('aucun texte extractible : PDF scanné, à polices encodées ou à flux compressés non pris en charge');
  return text;
}

// ---------------------------------------------------------------------------------------------
// Ingestion
// ---------------------------------------------------------------------------------------------

export interface MARIngestOptions {
  store: MARStore;
  /** Onglet bibliothèque qui reçoit les documents. Défaut : `lib-default`. */
  library?: string;
  /** Taille maximale d'un passage, en tokens estimés. Défaut : 300. */
  chunkTokens?: number;
  /** Passages par checkpoint (un lot = une racine de Merkle). Défaut : 32. */
  chunksPerCheckpoint?: number;
  /** Taille maximale d'un fichier. Défaut : 64 Mio. */
  maxFileBytes?: number;
  /** Agent partagé qui scelle dans `store`. Par défaut : un agent propre à cet ingesteur. */
  agent?: MARAgent;
}

export interface MARIngestResult {
  library: string;
  name: string;
  /** SHA-256 du fichier lu (pas du texte extrait). */
  sha256: string;
  kind: 'txt' | 'md' | 'pdf';
  bytes: number;
  chunks: number;
  checkpoints: number;
  /** Tête de la bibliothèque après ingestion. */
  headHash: string | null;
  /** Vrai si ce même fichier (nom et empreinte) était déjà entièrement ingéré : rien n'a été écrit. */
  skipped: boolean;
}

export class MARDocumentIngester {
  private readonly store: MARStore;
  private readonly agent: MARAgent;
  private readonly library: string;
  private readonly chunkTokens: number;
  private readonly perCheckpoint: number;
  private readonly maxFileBytes: number;

  constructor(options: MARIngestOptions) {
    this.store = options.store;
    this.library = options.library ?? MAR_DEFAULT_LIBRARY;
    if (!LIBRARY_RE.test(this.library)) throw new MARIngestError('nom de bibliothèque invalide (lettres, chiffres, _ et -, 64 max)');
    this.chunkTokens = options.chunkTokens ?? 300;
    this.perCheckpoint = options.chunksPerCheckpoint ?? 32;
    if (!Number.isSafeInteger(this.perCheckpoint) || this.perCheckpoint < 1) throw new MARIngestError('chunksPerCheckpoint doit être un entier >= 1');
    this.maxFileBytes = options.maxFileBytes ?? 64 * 2 ** 20;
    this.agent = options.agent ?? new MARAgent({ onSeal: this.store.onSeal });
    marChunkText('x', this.chunkTokens); // valide chunkTokens tout de suite
  }

  /** Lit, extrait, découpe et scelle un fichier .txt, .md/.markdown ou .pdf. */
  public async ingestFile(filePath: string, options: { name?: string; force?: boolean } = {}): Promise<MARIngestResult> {
    const ext = path.extname(filePath).toLowerCase();
    const kind = ext === '.pdf' ? 'pdf' : ext === '.md' || ext === '.markdown' ? 'md' : ext === '.txt' || ext === '' ? 'txt' : undefined;
    if (!kind) throw new MARIngestError(`type de fichier non pris en charge : ${ext} (txt, md, pdf)`);
    const st = await fs.stat(filePath);
    if (!st.isFile()) throw new MARIngestError(`${filePath} n'est pas un fichier`);
    if (st.size > this.maxFileBytes) throw new MARIngestError(`fichier trop gros (${st.size} octets, limite ${this.maxFileBytes})`);
    const buffer = await fs.readFile(filePath);
    const text = kind === 'pdf' ? marExtractPdfText(buffer) : buffer.toString('utf8');
    return this.seal(options.name ?? path.basename(filePath), kind, buffer, text, options.force ?? false);
  }

  /** Ingère un texte déjà en mémoire. `name` identifie la source dans les passages. */
  public ingestText(name: string, text: string, options: { force?: boolean } = {}): MARIngestResult {
    return this.seal(name, 'txt', Buffer.from(text, 'utf8'), text, options.force ?? false);
  }

  /** Vrai si le marqueur de fin (dernier lot) de ce document est déjà dans la chaîne de la bibliothèque. */
  private alreadyIngested(done: string): boolean {
    for (let cp = this.store.headOf(this.library); cp; ) {
      if (cp.summary === done) return true;
      const key = parentKeyOf(cp);
      cp = key === null ? undefined : this.store.lookup(key);
    }
    return false;
  }

  private seal(rawName: string, kind: MARIngestResult['kind'], buffer: Buffer, text: string, force: boolean): MARIngestResult {
    const name = rawName.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200);
    if (!name) throw new MARIngestError('nom de document vide');
    const chunks = marChunkText(text, this.chunkTokens);
    if (chunks.length === 0) throw new MARIngestError('document vide : rien à ingérer');
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const groups = Math.ceil(chunks.length / this.perCheckpoint);
    const label = (k: number) => `ingest:${name}:${sha256}:${k}/${groups}`;
    const base = { library: this.library, name, sha256, kind, bytes: buffer.length, chunks: chunks.length };
    if (!force && this.alreadyIngested(label(groups))) {
      return { ...base, checkpoints: 0, headHash: this.store.headOf(this.library)?.hash ?? null, skipped: true };
    }
    marSyncTab(this.agent, this.store, this.library);
    let last = null as string | null;
    for (let g = 0; g < groups; g++) {
      for (let i = g * this.perCheckpoint; i < Math.min(chunks.length, (g + 1) * this.perCheckpoint); i++) {
        const source: MARDocSource = { name, sha256, chunk: i, chunks: chunks.length };
        this.agent.addMessage(this.library, JSON.stringify({ role: 'document', content: chunks[i], source }));
      }
      last = this.agent.createMemoryCheckpoint(this.library, label(g + 1)).hash;
    }
    return { ...base, checkpoints: groups, headHash: last, skipped: false };
  }
}
