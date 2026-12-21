import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto';

/**
 * Signature du paquet : Ed25519 par `node:crypto` (ADR 0054). Aucune clé n'est lue ni écrite ici :
 * l'appelant fournit les PEM (configuration pour la clé privée, fichier de confiance pour la
 * clé publique). Les messages d'erreur ne contiennent jamais de matériel de clé.
 */

export class SignatureError extends Error {
  constructor(
    readonly code: 'KEY_INVALID' | 'SIGNATURE_INVALID',
    detail: string,
  ) {
    super(`${code} : ${detail}`);
    this.name = 'SignatureError';
  }
}

export interface KeyPairPem {
  privateKeyPem: string;
  publicKeyPem: string;
}

/** Paire éphémère : utilisée par les tests et la procédure de génération de la clé de la plateforme. */
export function generateSigningKeyPair(): KeyPairPem {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

/**
 * Clé privée Ed25519 : PEM PKCS#8, avec `\n` littéraux (variable d'environnement sur une ligne) ou
 * PEM encodé en base64.
 */
export function loadPrivateKey(value: string): KeyObject {
  let text = value.trim().replace(/\\n/g, '\n');
  if (!text.includes('-----BEGIN')) {
    try {
      text = Buffer.from(text, 'base64').toString('utf8');
    } catch {
      throw new SignatureError('KEY_INVALID', 'clé privée illisible');
    }
  }
  try {
    const key = createPrivateKey(text);
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('type');
    return key;
  } catch {
    throw new SignatureError('KEY_INVALID', 'clé privée Ed25519 illisible');
  }
}

export function loadPublicKey(pem: string): KeyObject {
  try {
    const key = createPublicKey(pem.trim().replace(/\\n/g, '\n'));
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('type');
    return key;
  } catch {
    throw new SignatureError('KEY_INVALID', 'clé publique Ed25519 illisible');
  }
}

/** Clé publique correspondant à une clé privée (le PEM public est publiable). */
export function publicKeyPemOf(privateKey: KeyObject): string {
  return createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).toString();
}

/** Identifiant de clé : SHA-256 de la clé publique (DER SPKI), en hexadécimal. */
export function keyIdOf(publicKey: KeyObject): string {
  return createHash('sha256')
    .update(publicKey.export({ type: 'spki', format: 'der' }))
    .digest('hex');
}

export function signBytes(data: Buffer, privateKey: KeyObject): Buffer {
  return sign(null, data, privateKey);
}

export function verifyBytes(data: Buffer, signature: Buffer, publicKey: KeyObject): boolean {
  if (signature.length !== 64) return false;
  return verify(null, data, publicKey, signature);
}
