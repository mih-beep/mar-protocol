/**
 * Signature asymétrique (Ed25519) d'un checkpoint : vérifiable publiquement sans partager de secret.
 * Contrairement au HMAC de MARStorage, le vérificateur ne peut pas forger de signature.
 * Aucune dépendance : node:crypto. Les clés sont échangées en hexadécimal (DER : SPKI public, PKCS#8 privé).
 *
 * Portée exacte : une signature prouve qu'UNE CLÉ PRÉCISE a signé ce checkpoint. Elle ne prouve rien
 * sur l'identité du détenteur de la clé : le vérificateur doit connaître la clé publique de confiance par
 * un autre canal, c'est pourquoi `trustedPublicKey` est obligatoire à la vérification.
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { marHash, marVerifyCheckpoint, type MARCheckpoint } from './mar-core.js';

export const MAR_SIG_ALG = 'ed25519' as const;
const SIG_DOMAIN = 'MAR/1.1:sig:';
const HEX = /^[0-9a-f]+$/;

export interface MARSigningKeys {
  /** Clé publique, DER SPKI en hexadécimal. À distribuer. */
  publicKey: string;
  /** Clé privée, DER PKCS#8 en hexadécimal. À garder secrète. */
  privateKey: string;
}

export interface MARSignature {
  alg: typeof MAR_SIG_ALG;
  checkpointHash: string;
  publicKey: string;
  signature: string; // 64 octets en hexadécimal
}

export function marGenerateSigningKeys(): MARSigningKeys {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('hex'),
    privateKey: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('hex')
  };
}

/** Empreinte courte et stable d'une clé publique, pour l'afficher ou la comparer. */
export function marKeyFingerprint(publicKey: string): string {
  return marHash('mar-key:' + publicKey);
}

const message = (cpHash: string): Buffer => Buffer.from(SIG_DOMAIN + cpHash, 'utf8');

export function marSignCheckpoint(cp: MARCheckpoint, privateKey: string): MARSignature {
  if (!marVerifyCheckpoint(cp)) throw new Error('[MAR-Sig] Refus de signer un checkpoint invalide');
  if (!HEX.test(privateKey)) throw new Error('[MAR-Sig] Clé privée invalide (DER PKCS#8 en hexadécimal attendu)');
  const priv = createPrivateKey({ key: Buffer.from(privateKey, 'hex'), format: 'der', type: 'pkcs8' });
  const pub = createPublicKey(priv).export({ format: 'der', type: 'spki' }).toString('hex');
  return {
    alg: MAR_SIG_ALG,
    checkpointHash: cp.hash,
    publicKey: pub,
    signature: sign(null, message(cp.hash), priv).toString('hex')
  };
}

/**
 * Vrai si : le checkpoint est valide, la signature porte sur CE checkpoint, la clé de la signature est
 * exactement `trustedPublicKey`, et la signature est correcte. Ne lève jamais.
 */
export function marVerifyCheckpointSignature(cp: MARCheckpoint, sig: MARSignature, trustedPublicKey: string): boolean {
  try {
    if (!marVerifyCheckpoint(cp)) return false;
    if (typeof sig !== 'object' || sig === null || sig.alg !== MAR_SIG_ALG) return false;
    if (sig.checkpointHash !== cp.hash || sig.publicKey !== trustedPublicKey) return false;
    if (!HEX.test(sig.signature) || sig.signature.length !== 128 || !HEX.test(trustedPublicKey)) return false;
    const pub = createPublicKey({ key: Buffer.from(trustedPublicKey, 'hex'), format: 'der', type: 'spki' });
    return verify(null, message(cp.hash), pub, Buffer.from(sig.signature, 'hex'));
  } catch {
    return false;
  }
}

// --- signature d'une empreinte (sceau d'un fichier .mar, d'une ancre) ----------------------------------------------------
/** Signature Ed25519 d'une empreinte SHA-256, séparée par « domaine » (une signature de fichier ne vaut pas signature d'ancre). */
export interface MARDigestSignature { alg: typeof MAR_SIG_ALG; publicKey: string; keyId: string; signature: string }

const digestMessage = (domain: string, digest: string): Buffer => Buffer.from(`MAR/2:${domain}:${digest}`, 'utf8');

export function marSignDigest(domain: string, digest: string, privateKey: string): MARDigestSignature {
  if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error('[MAR-Sig] empreinte invalide');
  if (!HEX.test(privateKey)) throw new Error('[MAR-Sig] Clé privée invalide (DER PKCS#8 en hexadécimal attendu)');
  const priv = createPrivateKey({ key: Buffer.from(privateKey, 'hex'), format: 'der', type: 'pkcs8' });
  const publicKey = createPublicKey(priv).export({ format: 'der', type: 'spki' }).toString('hex');
  return { alg: MAR_SIG_ALG, publicKey, keyId: marKeyFingerprint(publicKey), signature: sign(null, digestMessage(domain, digest), priv).toString('hex') };
}

/** Vrai si la signature est correcte pour la clé qu'elle annonce. Ne dit RIEN de la confiance : comparez `publicKey` à la clé que vous connaissez. */
export function marVerifyDigestSignature(domain: string, digest: string, sig: unknown): boolean {
  try {
    const s = sig as MARDigestSignature;
    if (typeof s !== 'object' || s === null || s.alg !== MAR_SIG_ALG || !HEX.test(s.publicKey ?? '') || !HEX.test(s.signature ?? '') || s.signature.length !== 128) return false;
    if (s.keyId !== marKeyFingerprint(s.publicKey)) return false;
    const pub = createPublicKey({ key: Buffer.from(s.publicKey, 'hex'), format: 'der', type: 'spki' });
    return verify(null, digestMessage(domain, digest), pub, Buffer.from(s.signature, 'hex'));
  } catch { return false; }
}
