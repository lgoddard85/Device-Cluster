import type { DevicePlatform } from './types.ts';

export interface NodeCryptoIdentity {
  signingPublicJwk: JsonWebKey;
  signingPrivateKey: CryptoKey;
  ecdhPublicJwk: JsonWebKey;
  ecdhPrivateKey: CryptoKey;
  fingerprint: string;
}

export interface DiscoveryBeaconPayload {
  nodeId: string;
  name: string;
  platform: DevicePlatform;
  cores: number;
  clusterId: string;
  signingPublicJwk: JsonWebKey;
  ecdhPublicJwk: JsonWebKey;
  fingerprint: string;
  autoApproveSameCluster: boolean;
  timestamp: number;
}

function getSubtle(): SubtleCrypto {
  if (typeof globalThis.crypto !== 'undefined' && globalThis.crypto.subtle) {
    return globalThis.crypto.subtle;
  }
  throw new Error('Web Crypto SubtleCrypto API is unavailable in this environment');
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(str: string): Uint8Array<ArrayBuffer> {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const binary = atob(padded);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function canonicalPublicJwk(jwk: JsonWebKey): { crv?: string; kty?: string; x?: string; y?: string } {
  return { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y };
}

export function canonicalBeaconString(payload: DiscoveryBeaconPayload): string {
  return JSON.stringify({
    nodeId: payload.nodeId,
    name: payload.name,
    platform: payload.platform,
    cores: payload.cores,
    clusterId: payload.clusterId,
    ecdhPublicJwk: canonicalPublicJwk(payload.ecdhPublicJwk),
    fingerprint: payload.fingerprint,
    autoApproveSameCluster: payload.autoApproveSameCluster,
    timestamp: payload.timestamp,
  });
}

export async function computeKeyFingerprint(jwk: JsonWebKey): Promise<string> {
  const subtle = getSubtle();
  const canonical = JSON.stringify(canonicalPublicJwk(jwk));
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  const bytes = new Uint8Array(digest);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0').toUpperCase())
    .join('');
}

export function formatShortFingerprint(fingerprint: string): string {
  const clean = fingerprint.replace(/[^A-Fa-f0-9]/g, '').toUpperCase().slice(0, 12);
  return clean.match(/.{1,2}/g)?.join(':') ?? fingerprint;
}

export async function generateNodeIdentity(opts?: {
  extractable?: boolean;
}): Promise<NodeCryptoIdentity> {
  const subtle = getSubtle();
  const extractable = opts?.extractable ?? false;
  const signingPair = await subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    extractable,
    ['sign', 'verify'],
  );
  const ecdhPair = await subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    extractable,
    ['deriveBits'],
  );

  const signingPublicJwk = await subtle.exportKey('jwk', signingPair.publicKey);
  const ecdhPublicJwk = await subtle.exportKey('jwk', ecdhPair.publicKey);
  const fingerprint = await computeKeyFingerprint(signingPublicJwk);

  return {
    signingPublicJwk,
    signingPrivateKey: signingPair.privateKey,
    ecdhPublicJwk,
    ecdhPrivateKey: ecdhPair.privateKey,
    fingerprint,
  };
}

export async function signDiscoveryBeacon(
  payload: DiscoveryBeaconPayload,
  privateKey: CryptoKey,
): Promise<string> {
  const subtle = getSubtle();
  const encoded = new TextEncoder().encode(canonicalBeaconString(payload));
  const sig = await subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    privateKey,
    encoded,
  );
  return toBase64Url(new Uint8Array(sig));
}

export async function verifyDiscoveryBeacon(
  payload: DiscoveryBeaconPayload,
  signatureBase64Url: string,
): Promise<boolean> {
  try {
    const subtle = getSubtle();
    const expectedFp = await computeKeyFingerprint(payload.signingPublicJwk);
    if (expectedFp !== payload.fingerprint) {
      return false;
    }
    const pubKey = await subtle.importKey(
      'jwk',
      payload.signingPublicJwk,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    const encoded = new TextEncoder().encode(canonicalBeaconString(payload));
    const sigBytes = fromBase64Url(signatureBase64Url);
    return await subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      pubKey,
      sigBytes,
      encoded,
    );
  } catch {
    return false;
  }
}

export async function deriveSasCode(
  localEcdhPrivateKey: CryptoKey,
  remoteEcdhPublicJwk: JsonWebKey,
  localFingerprint: string,
  remoteFingerprint: string,
): Promise<string> {
  const subtle = getSubtle();
  const remotePub = await subtle.importKey(
    'jwk',
    remoteEcdhPublicJwk,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
  const sharedBits = await subtle.deriveBits(
    { name: 'ECDH', public: remotePub },
    localEcdhPrivateKey,
    256,
  );
  // Sort fingerprints deterministically so both devices get the exact same SAS string
  const ordered = [localFingerprint, remoteFingerprint].sort().join('|');
  const saltBytes = new TextEncoder().encode(ordered);
  const combined = new Uint8Array(sharedBits.byteLength + saltBytes.length);
  combined.set(new Uint8Array(sharedBits), 0);
  combined.set(saltBytes, sharedBits.byteLength);

  const hash = await subtle.digest('SHA-256', combined);
  const view = new DataView(hash);
  const num = view.getUint32(0, false) % 1_000_000;
  const padded = String(num).padStart(6, '0');
  return `${padded.slice(0, 3)}-${padded.slice(3, 6)}`;
}
