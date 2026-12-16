/**
 * Conteneur ZIP minimal (sans dépendance) : de quoi écrire et relire un fichier `.mar`.
 * Écriture : entrées « deflate » (ou « stored » si la compression n'aide pas), date fixée (sortie déterministe, à contenu égal
 * octets égaux), pas de ZIP64 (≤ 65 535 entrées, ≤ 4 Gio). Lecture : défensive, car le fichier vient de n'importe où :
 * noms contrôlés (pas de `..`, de chemin absolu ni de `\`), doublons refusés, CRC-32 et tailles vérifiés, décompression bornée
 * (protection contre les « bombes »), méthodes autres que stored/deflate refusées, entrées chiffrées refusées.
 */
import * as crypto from 'node:crypto';
import * as zlib from 'node:zlib';
import { isSafeEntryName } from './portable.js';


export class MARZipError extends Error {
  constructor(message: string) { super(message); this.name = 'MARZipError'; }
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();

export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_END = 0x06054b50;
const SEAL_PREFIX = 'MAR-SEAL1:';
const DOS_TIME = 0;
const DOS_DATE = (0 << 9) | (1 << 5) | 1; // 1980-01-01 : sortie reproductible

const NAME_RE = /^[A-Za-z0-9._\-][A-Za-z0-9._\-/]{0,200}$/;
/** Noms POSIX uniquement : `\\`, chemins absolus, lettres de lecteur et `..` sont refusés (Zip Slip), jamais « normalisés ». */
function checkName(name: string): void {
  if (!NAME_RE.test(name) || !isSafeEntryName(name)) throw new MARZipError(`nom d'entrée refusé : ${JSON.stringify(name.slice(0, 80))}`);
}

/** Forme renvoyée par `inflateRawSync` avec `info: true` (présente à l'exécution, absente des typages Node installés). */
interface InflatedWithInfo { buffer: Buffer; engine: { bytesWritten: number } }
const inflateRawWithInfo = zlib.inflateRawSync as unknown as (buf: Uint8Array, options: zlib.ZlibOptions & { info: true }) => InflatedWithInfo;

export interface MARZipEntry { name: string; data: Uint8Array }

export function zipWrite(entries: readonly MARZipEntry[]): Buffer {
  if (entries.length > 65_535) throw new MARZipError('trop d\'entrées pour un fichier .mar (65 535 maximum)');
  const seen = new Set<string>();
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    checkName(e.name);
    if (seen.has(e.name)) throw new MARZipError(`entrée en double : ${e.name}`);
    seen.add(e.name);
    const raw = Buffer.from(e.data.buffer, e.data.byteOffset, e.data.byteLength);
    const deflated = zlib.deflateRawSync(raw, { level: 9 });
    const useDeflate = deflated.length < raw.length;
    const body = useDeflate ? deflated : raw;
    if (raw.length >= 0xffffffff || offset + body.length >= 0xffffffff) throw new MARZipError('fichier .mar trop gros (4 Gio maximum)');
    const name = Buffer.from(e.name, 'utf8');
    const crc = crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(SIG_LOCAL, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); // 0x0800 : noms en UTF-8
    local.writeUInt16LE(useDeflate ? 8 : 0, 8); local.writeUInt16LE(DOS_TIME, 10); local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(name.length, 26);
    parts.push(local, name, body);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(SIG_CENTRAL, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(useDeflate ? 8 : 0, 10); cen.writeUInt16LE(DOS_TIME, 12); cen.writeUInt16LE(DOS_DATE, 14);
    cen.writeUInt32LE(crc, 16); cen.writeUInt32LE(body.length, 20); cen.writeUInt32LE(raw.length, 24); cen.writeUInt16LE(name.length, 28);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, name);
    offset += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(central);
  // Sceau : SHA-256 de tout ce qui précède l'enregistrement de fin, dans le commentaire de l'archive. Un octet modifié
  // n'importe où (y compris dans les champs que le format ne protège pas) est donc détecté.
  const sealText = Buffer.from(SEAL_PREFIX + crypto.createHash('sha256').update(Buffer.concat([...parts, cd])).digest('hex'), 'utf8');
  const end = Buffer.alloc(22 + sealText.length);
  sealText.copy(end, 22); end.writeUInt16LE(sealText.length, 20);
  end.writeUInt32LE(SIG_END, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}

export interface MARZipReadOptions {
  /** Taille décompressée maximale, tout fichier confondu. Défaut : 2 Gio. */
  maxTotalBytes?: number;
  /** Taille décompressée maximale d'une entrée. Défaut : 1 Gio. */
  maxEntryBytes?: number;
  /** Exige le sceau global écrit par `zipWrite` (tout octet modifié le fait échouer). */
  requireSeal?: boolean;
  /** Nombre maximal d'entrées. Défaut : 20 000. */
  maxEntries?: number;
  /** Au-delà de 64 Mio décompressés, rapport décompressé/compressé maximal toléré (défaut 200 : un vrai fichier .mar est loin de ce rapport). */
  maxRatio?: number;
}

export function zipRead(buf: Buffer, options: MARZipReadOptions = {}): Map<string, Buffer> {
  const maxTotal = options.maxTotalBytes ?? 2 * 2 ** 30;
  const maxEntry = options.maxEntryBytes ?? 2 ** 30;
  if (buf.length < 22 || buf.readUInt32LE(0) !== SIG_LOCAL) throw new MARZipError("ce n'est pas un fichier .mar (en-tête inconnu)");
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65_535); i--) if (buf.readUInt32LE(i) === SIG_END) { eocd = i; break; }
  if (eocd < 0) throw new MARZipError('fichier .mar tronqué ou illisible (fin de l\'archive introuvable)');
  const commentLen = buf.readUInt16LE(eocd + 20);
  if (eocd + 22 + commentLen !== buf.length || buf.readUInt32LE(eocd + 4) !== 0 || buf.readUInt16LE(eocd + 6) !== 0 || buf.readUInt16LE(eocd + 8) !== buf.readUInt16LE(eocd + 10)) throw new MARZipError('fichier .mar corrompu (fin d\'archive invalide)');
  if (options.requireSeal) {
    const want = SEAL_PREFIX + crypto.createHash('sha256').update(buf.subarray(0, eocd)).digest('hex');
    if (buf.subarray(eocd + 22).toString('utf8') !== want) throw new MARZipError("l'empreinte globale du fichier ne correspond plus");
  }
  const count = buf.readUInt16LE(eocd + 10);
  if (count > (options.maxEntries ?? 20_000)) throw new MARZipError(`trop d'entrées (${count}) : fichier suspect`);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOff = buf.readUInt32LE(eocd + 16);
  if (cdOff + cdSize !== eocd) throw new MARZipError('fichier .mar corrompu (répertoire central hors limites)');
  const out = new Map<string, Buffer>();
  let p = cdOff;
  const cdEnd = cdOff + cdSize;
  let total = 0;
  let totalCompressed = 0;
  const spans: [number, number][] = [];
  for (let i = 0; i < count; i++) {
    if (p + 46 > cdEnd || buf.readUInt32LE(p) !== SIG_CENTRAL) throw new MARZipError('fichier .mar corrompu (répertoire central invalide)');
    const flags = buf.readUInt16LE(p + 8), method = buf.readUInt16LE(p + 10), crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28), xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32), lho = buf.readUInt32LE(p + 42);
    if (p + 46 + nlen + xlen + clen > cdEnd) throw new MARZipError('fichier .mar corrompu (entrée centrale hors limites)');
    if (xlen !== 0 || clen !== 0 || buf.readUInt16LE(p + 34) !== 0) throw new MARZipError('champs ZIP supplémentaires ou multi-disque non pris en charge');
    const name = buf.subarray(p + 46, p + 46 + nlen).toString('utf8');
    p += 46 + nlen + xlen + clen;
    checkName(name);
    if (out.has(name)) throw new MARZipError(`entrée en double : ${name}`);
    // Le writer MAR n'émet que le bit UTF-8. Refuser les autres drapeaux ZIP
    // (data descriptor, chiffrement fort, patch data...) évite des interprétations divergentes.
    if (flags !== 0x0800) throw new MARZipError(`drapeaux ZIP non pris en charge : ${name}`);
    if (method !== 0 && method !== 8) throw new MARZipError(`méthode de compression non prise en charge pour ${name}`);
    if (usize > maxEntry) throw new MARZipError(`entrée trop grosse : ${name}`);
    total += usize;
    totalCompressed += csize;
    if (total > maxTotal) throw new MARZipError('contenu décompressé trop gros (fichier suspect)');
    if (total > 64 * 2 ** 20 && total / Math.max(1, totalCompressed) > (options.maxRatio ?? 200)) throw new MARZipError('rapport de compression anormal (bombe de décompression ?)');
    if (lho + 30 > buf.length || buf.readUInt32LE(lho) !== SIG_LOCAL) throw new MARZipError(`fichier .mar corrompu (en-tête local de ${name})`);
    // l'en-tête local doit dire la même chose que le répertoire central (sinon deux lecteurs verraient deux fichiers différents)
    const lnlen = buf.readUInt16LE(lho + 26);
    if (lnlen !== nlen || buf.subarray(lho + 30, lho + 30 + lnlen).toString('utf8') !== name || buf.readUInt16LE(lho + 6) !== flags || buf.readUInt16LE(lho + 8) !== method
      || buf.readUInt32LE(lho + 14) !== crc || buf.readUInt32LE(lho + 18) !== csize || buf.readUInt32LE(lho + 22) !== usize) throw new MARZipError(`en-tête local incohérent pour ${name} (fichier altéré)`);
    const localExtra = buf.readUInt16LE(lho + 28);
    if (localExtra !== 0) throw new MARZipError(`champ supplémentaire ZIP local non pris en charge : ${name}`);
    const start = lho + 30 + lnlen + localExtra;
    if (start + csize > cdOff) throw new MARZipError(`fichier .mar tronqué (${name})`);
    spans.push([lho, start + csize]);
    const body = buf.subarray(start, start + csize);
    let data: Buffer;
    if (method === 0) data = Buffer.from(body);
    else {
      let inflated: InflatedWithInfo;
      try { inflated = inflateRawWithInfo(body, { maxOutputLength: Math.max(1, usize), info: true }); }
      catch { throw new MARZipError(`données illisibles dans ${name} (fichier altéré ou tronqué)`); }
      // Le flux deflate doit consommer exactement les `csize` octets déclarés : des octets en trop sont refusés, pas ignorés.
      if (inflated.engine.bytesWritten !== csize) throw new MARZipError(`octets non déclarés après les données compressées de ${name} (fichier altéré)`);
      data = inflated.buffer;
    }
    if (data.length !== usize) throw new MARZipError(`taille incorrecte pour ${name} (fichier altéré)`);
    if (crc32(data) !== crc) throw new MARZipError(`somme de contrôle incorrecte pour ${name} (fichier altéré)`);
    out.set(name, data);
  }
  if (p !== cdEnd) throw new MARZipError('octets non déclarés dans le répertoire central (archive ambiguë)');
  // les entrées doivent se suivre sans chevauchement ni trou (un octet non décrit pourrait cacher quelque chose)
  spans.sort((a, b) => a[0] - b[0]);
  let cursor = 0;
  for (const [a, b] of spans) { if (a !== cursor) throw new MARZipError('octets non déclarés dans le fichier (altéré)'); cursor = b; }
  if (cursor !== cdOff) throw new MARZipError('octets non déclarés avant le répertoire central (altéré)');
  return out;
}
