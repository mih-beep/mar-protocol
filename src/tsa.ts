/**
 * Client RFC 3161 (horodatage) intégré, sans dépendance : construit la requête DER, interroge une TSA, vérifie le jeton.
 *
 * Ce que la vérification établit : (1) le jeton est une réponse « accordée » ; (2) l'empreinte horodatée est celle du manifeste du `.mar` ;
 * (3) le jeton est bien signé par le certificat qu'il embarque (signature CMS vérifiée) et son condensé de contenu est correct ;
 * (4) la date `genTime` que la TSA a attestée. Avec `caPem`, le certificat de la TSA doit en plus être signé par cette autorité (UNE
 * étape : pas de chaîne d'intermédiaires, pas de CRL/OCSP). Sans `caPem`, on sait que le jeton est cohérent, pas QUI l'a émis :
 * à vous d'épingler le certificat de la TSA que vous jugez de confiance. Validé contre des jetons produits par `openssl ts` ; non validé
 * contre un vrai service (FreeTSA, etc.) faute d'accès réseau pendant le développement.
 */
import * as crypto from 'node:crypto';
import { zipRead } from './zip.js';

export class MARTsaError extends Error {
  constructor(message: string) { super(message); this.name = 'MARTsaError'; }
}

// --- DER minimal ---------------------------------------------------------------------------------------------------
export interface Der { tag: number; start: number; header: number; length: number; end: number; buf: Buffer }
export function derRead(buf: Buffer, at = 0): Der {
  if (at + 2 > buf.length) throw new MARTsaError('DER tronqué');
  const tag = buf[at]; let len = buf[at + 1]; let header = 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n === 0 || n > 4 || at + 2 + n > buf.length) throw new MARTsaError('DER : longueur invalide');
    len = 0; for (let i = 0; i < n; i++) len = len * 256 + buf[at + 2 + i];
    header = 2 + n;
  }
  const end = at + header + len;
  if (end > buf.length) throw new MARTsaError('DER tronqué');
  return { tag, start: at, header, length: len, end, buf };
}
export const derBody = (d: Der): Buffer => d.buf.subarray(d.start + d.header, d.end);
export const derRaw = (d: Der): Buffer => d.buf.subarray(d.start, d.end);
export function derChildren(d: Der): Der[] {
  const out: Der[] = []; const b = derBody(d);
  for (let at = 0; at < b.length; ) { const c = derRead(b, at); out.push(c); at = c.end; }
  return out;
}
const len = (n: number): Buffer => (n < 128 ? Buffer.from([n]) : n < 256 ? Buffer.from([0x81, n]) : n < 65536 ? Buffer.from([0x82, n >> 8, n & 255]) : Buffer.from([0x83, n >> 16, (n >> 8) & 255, n & 255]));
export const derEnc = (tag: number, body: Buffer): Buffer => Buffer.concat([Buffer.from([tag]), len(body.length), body]);
export const derSeq = (...p: Buffer[]): Buffer => derEnc(0x30, Buffer.concat(p));
export const derInt = (n: number | Buffer): Buffer => {
  let b = typeof n === 'number' ? Buffer.from(n.toString(16).padStart(Math.ceil(n.toString(16).length / 2) * 2, '0'), 'hex') : n;
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return derEnc(0x02, b);
};
export const derOid = (oid: string): Buffer => {
  const p = oid.split('.').map(Number); const out = [p[0] * 40 + p[1]];
  for (const x of p.slice(2)) { const s: number[] = [x & 127]; for (let v = x >> 7; v > 0; v >>= 7) s.unshift((v & 127) | 128); out.push(...s); }
  return derEnc(0x06, Buffer.from(out));
};
const oidOf = (d: Der): string => {
  const b = derBody(d); const out: number[] = [Math.floor(b[0] / 40), b[0] % 40]; let v = 0;
  for (let i = 1; i < b.length; i++) { v = v * 128 + (b[i] & 127); if (!(b[i] & 128)) { out.push(v); v = 0; } }
  return out.join('.');
};
const intOf = (d: Der): bigint => BigInt('0x' + (derBody(d).toString('hex') || '0'));

export const OID_SHA256 = '2.16.840.1.101.3.4.2.1';
const HASH_OIDS: Record<string, string> = { '2.16.840.1.101.3.4.2.1': 'sha256', '2.16.840.1.101.3.4.2.2': 'sha384', '2.16.840.1.101.3.4.2.3': 'sha512', '1.3.14.3.2.26': 'sha1' };
const OID_SIGNED_DATA = '1.2.840.113549.1.7.2';
const OID_TSTINFO = '1.2.840.113549.1.9.16.1.4';
const OID_MESSAGE_DIGEST = '1.2.840.113549.1.9.4';

// --- requête et réponse ---------------------------------------------------------------------------------------------
/** TimeStampReq (RFC 3161 §2.4.1) pour un SHA-256, avec nonce et demande du certificat. */
export function marTsaRequest(digestHex: string, nonceIn: Buffer = crypto.randomBytes(8)): { der: Buffer; nonce: Buffer } {
  if (!/^[0-9a-f]{64}$/.test(digestHex)) throw new MARTsaError('empreinte SHA-256 invalide');
  let nonce = nonceIn;
  while (nonce.length > 1 && nonce[0] === 0) nonce = nonce.subarray(1); // DER : entier minimal (sinon openssl rejette « wrong format »)
  const imprint = derSeq(derSeq(derOid(OID_SHA256), Buffer.from([0x05, 0x00])), derEnc(0x04, Buffer.from(digestHex, 'hex')));
  return { der: derSeq(derInt(1), imprint, derInt(nonce), Buffer.from([0x01, 0x01, 0xff])), nonce };
}

export interface MARTimestamp {
  /** Date attestée par la TSA (ISO 8601, UTC). */
  genTime: string;
  digestHex: string;
  hashAlgorithm: string;
  serial: string;
  policy: string;
  /** Sujet du certificat de la TSA qui a signé. */
  signer: string;
  /** SHA-256 du certificat de la TSA. */
  signerCertSha256: string;
  /** Le certificat est-il signé par l'autorité fournie ? `undefined` si aucune n'a été fournie. */
  signerTrusted?: boolean;
  nonceHex?: string;
}

const genTimeOf = (s: string): string => {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\.(\d+))?Z$/.exec(s);
  if (!m) throw new MARTsaError(`genTime illisible : ${s}`);
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${m[7] ? '.' + m[7] : ''}Z`;
};

/**
 * Vérifie un jeton (TimeStampToken, CMS) ou une réponse complète (TimeStampResp) et renvoie ce qu'il atteste.
 * Lève `MARTsaError` si : statut non accordé, signature CMS invalide, condensé de contenu faux, empreinte différente de `expectedDigestHex`,
 * nonce différent de `expectedNonce`, ou certificat non signé par `caPem` quand il est fourni.
 */
export function marTsaVerify(tsr: Buffer, options: { expectedDigestHex: string; expectedNonce?: Buffer; caPem?: string }): MARTimestamp {
  let top = derRead(tsr);
  if (top.tag !== 0x30 || top.end !== tsr.length) throw new MARTsaError('ce n\'est pas un jeton RFC 3161 (DER)');
  let token = top;
  const first = derChildren(top);
  if (first[0]?.tag === 0x30) { // TimeStampResp : PKIStatusInfo puis token
    const status = Number(intOf(derChildren(first[0])[0]));
    if (status !== 0 && status !== 1) throw new MARTsaError(`la TSA a refusé la demande (statut ${status})`);
    if (!first[1]) throw new MARTsaError('réponse sans jeton');
    token = first[1];
  }
  const ci = derChildren(token);
  if (oidOf(ci[0]) !== OID_SIGNED_DATA) throw new MARTsaError('le jeton n\'est pas un CMS SignedData');
  const sd = derChildren(derChildren(ci[1])[0]);
  const encap = sd.find((x, i) => i >= 2 && x.tag === 0x30)!;
  const encapKids = derChildren(encap);
  if (oidOf(encapKids[0]) !== OID_TSTINFO) throw new MARTsaError('contenu du jeton : TSTInfo absent');
  const tstBytes = derBody(derChildren(encapKids[1])[0]);
  const tst = derChildren(derRead(tstBytes));
  const policy = oidOf(tst[1]);
  const imprint = derChildren(tst[2]);
  const hashAlg = HASH_OIDS[oidOf(derChildren(imprint[0])[0])];
  if (!hashAlg) throw new MARTsaError('algorithme de hachage du jeton non pris en charge');
  const digestHex = derBody(imprint[1]).toString('hex');
  const serial = intOf(tst[3]).toString(16);
  const genTime = genTimeOf(derBody(tst[4]).toString('ascii'));
  let nonceHex: string | undefined;
  for (const x of tst.slice(5)) if (x.tag === 0x02) nonceHex = derBody(x).toString('hex').replace(/^0+(?=.)/, '');
  if (hashAlg !== 'sha256' || digestHex !== options.expectedDigestHex) throw new MARTsaError("l'empreinte horodatée n'est pas celle du manifeste de ce .mar (le jeton ne correspond pas à ce fichier)");
  if (options.expectedNonce && nonceHex !== options.expectedNonce.toString('hex').replace(/^0+(?=.)/, '')) throw new MARTsaError('nonce différent : réponse rejouée ou destinée à une autre demande');

  // signature CMS
  const certsNode = sd.find((x) => x.tag === 0xa0);
  const certs = certsNode ? derChildren(certsNode).map((c) => { try { return new crypto.X509Certificate(derRaw(c)); } catch { return undefined; } }).filter((c): c is crypto.X509Certificate => c !== undefined) : [];
  const signerInfos = sd[sd.length - 1];
  const si = derChildren(derChildren(signerInfos)[0]);
  const dAlg = HASH_OIDS[oidOf(derChildren(si[2])[0])];
  const attrsIdx = si.findIndex((x) => x.tag === 0xa0);
  if (!dAlg || attrsIdx < 0) throw new MARTsaError('SignerInfo non pris en charge (attributs signés requis)');
  const attrs = si[attrsIdx];
  const md = derChildren(attrs).find((a) => oidOf(derChildren(a)[0]) === OID_MESSAGE_DIGEST);
  const mdv = md ? derBody(derChildren(derChildren(md)[1])[0]) : undefined;
  if (!mdv || !mdv.equals(crypto.createHash(dAlg).update(tstBytes).digest())) throw new MARTsaError('condensé du contenu du jeton incorrect : jeton altéré');
  const signedBytes = Buffer.concat([Buffer.from([0x31]), derRaw(attrs).subarray(1)]); // [0] IMPLICIT → SET OF pour le calcul
  const sig = derBody(si[attrsIdx + 2]);
  const cert = certs.find((c) => { try { return crypto.verify(dAlg, signedBytes, c.publicKey, sig); } catch { return false; } });
  if (!cert) throw new MARTsaError("signature du jeton invalide : aucun certificat embarqué ne la valide");
  const out: MARTimestamp = { genTime, digestHex, hashAlgorithm: hashAlg, serial, policy, signer: cert.subject.replace(/\n/g, ', '), signerCertSha256: crypto.createHash('sha256').update(cert.raw).digest('hex'), ...(nonceHex ? { nonceHex } : {}) };
  if (options.caPem !== undefined) {
    const ca = new crypto.X509Certificate(options.caPem);
    out.signerTrusted = cert.verify(ca.publicKey) && cert.checkIssued(ca);
    if (!out.signerTrusted) throw new MARTsaError("le certificat de la TSA n'est pas signé par l'autorité fournie");
  }
  return out;
}

// --- liaison au .mar ------------------------------------------------------------------------------------------------
/** Ce qui est horodaté : le SHA-256 du manifeste (`manifest.json`), qui contient l'empreinte globale, donc les têtes de toutes les sessions. */
export function marManifestDigest(marBytes: Buffer): string {
  const m = zipRead(marBytes, { requireSeal: true }).get('manifest.json');
  if (!m) throw new MARTsaError("ce n'est pas un fichier .mar (manifeste absent)");
  return crypto.createHash('sha256').update(m).digest('hex');
}

/** Demande un jeton à une TSA (POST application/timestamp-query) et le vérifie avant de le rendre. */
export async function marTsaStamp(marBytes: Buffer, options: { url: string; fetch?: typeof fetch; timeoutMs?: number; caPem?: string }): Promise<{ tsr: Buffer; timestamp: MARTimestamp }> {
  const digestHex = marManifestDigest(marBytes);
  const { der, nonce } = marTsaRequest(digestHex);
  let res: Response;
  try {
    res = await (options.fetch ?? fetch)(options.url, { method: 'POST', headers: { 'content-type': 'application/timestamp-query', accept: 'application/timestamp-reply' }, body: new Uint8Array(der), signal: AbortSignal.timeout(options.timeoutMs ?? 30_000) });
  } catch (err) { throw new MARTsaError(`TSA injoignable (${(err as Error).message})`); }
  if (!res.ok) throw new MARTsaError(`la TSA a répondu HTTP ${res.status}`);
  const tsr = Buffer.from(await res.arrayBuffer());
  return { tsr, timestamp: marTsaVerify(tsr, { expectedDigestHex: digestHex, expectedNonce: nonce, caPem: options.caPem }) };
}
