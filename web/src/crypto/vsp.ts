/**
 * The VaultSpec protocol primitives, copied unchanged from Pass (vaultspec-pass FE/web/src/crypto/vsp.ts,
 * checked there against FE/spec/test-vectors.json and xwing-vectors.json). Mail and Drive encrypt with the same code.
 * Keep the two copies identical; vsp.test.ts checks the X-Wing vectors here too.
 */
import { ed25519, x25519 } from '@noble/curves/ed25519.js'
import { hkdf as nobleHkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { sha3_256, shake256 } from '@noble/hashes/sha3.js'
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js'
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js'

export const VERSION = 1

export function hkdf(ikm: Uint8Array, info: string, length = 32): Uint8Array {
  return nobleHkdf(sha256, ikm, undefined, utf8(info), length)
}

// ─── Encoding ────────────────────────────────────────────────────────────────

export function b64(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function unb64(text: string): Uint8Array {
  const s = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4))
  const out = new Uint8Array(s.length)
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i)
  return out
}

export const utf8 = (s: string) => new TextEncoder().encode(s)
export const fromUtf8 = (b: Uint8Array) => new TextDecoder().decode(b)

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) { out.set(p, at); at += p.length }
  return out
}

export function random(n: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(n))
}

export function uuid(): string {
  return crypto.randomUUID().toLowerCase()
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')

// ─── Envelopes ───────────────────────────────────────────────────────────────

export interface Envelope { v: number; n: string; c: string }

export class DecryptionError extends Error {
  constructor(message = 'Could not decrypt') { super(message) }
}

async function aesKey(key: Uint8Array, use: KeyUsage) {
  if (key.length !== 32) throw new DecryptionError('Bad key length')
  return crypto.subtle.importKey('raw', key as BufferSource, 'AES-GCM', false, [use])
}

async function gcmEncrypt(key: Uint8Array, nonce: Uint8Array, data: Uint8Array, aad: string) {
  const k = await aesKey(key, 'encrypt')
  return new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce as BufferSource, additionalData: utf8(aad) as BufferSource }, k, data as BufferSource))
}

async function gcmDecrypt(key: Uint8Array, nonce: Uint8Array, data: Uint8Array, aad: string) {
  const k = await aesKey(key, 'decrypt')
  try {
    return new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: nonce as BufferSource, additionalData: utf8(aad) as BufferSource }, k, data as BufferSource))
  } catch {
    throw new DecryptionError()
  }
}

export async function seal(key: Uint8Array, plaintext: Uint8Array, aad: string, nonce = random(12)): Promise<Envelope> {
  return { v: VERSION, n: b64(nonce), c: b64(await gcmEncrypt(key, nonce, plaintext, aad)) }
}

export async function open(key: Uint8Array, envelope: Envelope, aad: string): Promise<Uint8Array> {
  if (!envelope || envelope.v !== VERSION) throw new DecryptionError('Unsupported envelope version')
  return gcmDecrypt(key, unb64(envelope.n), unb64(envelope.c), aad)
}

export async function encryptJSON(key: Uint8Array, value: unknown, aad: string): Promise<Envelope> {
  return seal(key, utf8(JSON.stringify(value)), aad)
}

export async function decryptJSON<T = Record<string, unknown>>(key: Uint8Array, envelope: Envelope, aad: string): Promise<T> {
  return JSON.parse(fromUtf8(await open(key, envelope, aad))) as T
}

// ─── X-Wing ──────────────────────────────────────────────────────────────────

const XWING_LABEL = new Uint8Array([0x5c, 0x2e, 0x2f, 0x2f, 0x5e, 0x5c])

function xwingExpand(seed: Uint8Array) {
  const e = shake256(seed, { dkLen: 96 })
  const { publicKey: pkM, secretKey: skM } = ml_kem768.keygen(e.slice(0, 64))
  const skX = e.slice(64, 96)
  const pkX = x25519.getPublicKey(skX)
  return { pkM, skM, skX, pkX }
}

const combine = (ssM: Uint8Array, ssX: Uint8Array, ctX: Uint8Array, pkX: Uint8Array) =>
  sha3_256(concat(ssM, ssX, ctX, pkX, XWING_LABEL))

export function xwingPublicKey(seed: Uint8Array): Uint8Array {
  const { pkM, pkX } = xwingExpand(seed)
  return concat(pkM, pkX)
}

export function xwingEncapsulate(pk: Uint8Array, eseed?: Uint8Array): { ss: Uint8Array; ct: Uint8Array } {
  if (pk.length !== 1216) throw new Error('Bad X-Wing public key')
  const pkM = pk.slice(0, 1184), pkX = pk.slice(1184)
  const ekX = eseed ? eseed.slice(32, 64) : random(32)
  const ctX = x25519.getPublicKey(ekX)
  const ssX = x25519.getSharedSecret(ekX, pkX)
  const { cipherText: ctM, sharedSecret: ssM } = ml_kem768.encapsulate(pkM, eseed ? eseed.slice(0, 32) : undefined)
  return { ss: combine(ssM, ssX, ctX, pkX), ct: concat(ctM, ctX) }
}

export function xwingDecapsulate(seed: Uint8Array, ct: Uint8Array): Uint8Array {
  if (ct.length !== 1120) throw new Error('Bad X-Wing ciphertext')
  const { skM, skX, pkX } = xwingExpand(seed)
  const ctM = ct.slice(0, 1088), ctX = ct.slice(1088)
  return combine(ml_kem768.decapsulate(ctM, skM), x25519.getSharedSecret(skX, ctX), ctX, pkX)
}

// ─── User keys ───────────────────────────────────────────────────────────────

export interface PrivateKeys { xwing: Uint8Array; ed25519: Uint8Array; mldsa65: Uint8Array }
export interface PublicKeys { xwing: Uint8Array; ed25519: Uint8Array; mldsa65: Uint8Array }
export interface KeysJSON { v: number; xwing: string; ed25519: string; mldsa65: string }
export interface Signature { v: number; ed25519: string; mldsa65: string }

export const keysToJSON = (k: PrivateKeys | PublicKeys): KeysJSON =>
  ({ v: VERSION, xwing: b64(k.xwing), ed25519: b64(k.ed25519), mldsa65: b64(k.mldsa65) })

export const keysFromJSON = (j: KeysJSON): PrivateKeys =>
  ({ xwing: unb64(j.xwing), ed25519: unb64(j.ed25519), mldsa65: unb64(j.mldsa65) })

export function publicKeysOf(priv: PrivateKeys): PublicKeys {
  return {
    xwing: xwingPublicKey(priv.xwing),
    ed25519: ed25519.getPublicKey(priv.ed25519),
    mldsa65: ml_dsa65.keygen(priv.mldsa65).publicKey,
  }
}

export const encodedPublic = (k: PublicKeys) => concat(k.xwing, k.ed25519, k.mldsa65)

export function fingerprint(k: PublicKeys): string {
  const h = hex(sha256(encodedPublic(k))).slice(0, 32)
  return h.match(/.{4}/g)!.join(' ')
}

export const bundleMessage = (k: PublicKeys) => concat(utf8('vsp:v1:public-keys:'), encodedPublic(k))

/** Signed to replace a forgotten second password from a device where the vault is open (protocol §5). */
export const resetUnlockMessage = (userId: string, salt: Uint8Array, authKey: Uint8Array) =>
  concat(utf8(`vsp:v1:reset-unlock:${userId}:`), salt, authKey)

export function sign(priv: PrivateKeys, message: Uint8Array): Signature {
  const ml = ml_dsa65.keygen(priv.mldsa65).secretKey
  return { v: VERSION, ed25519: b64(ed25519.sign(message, priv.ed25519)), mldsa65: b64(ml_dsa65.sign(message, ml)) }
}

export function verify(pub: PublicKeys, message: Uint8Array, sig: Signature): boolean {
  try {
    return ed25519.verify(unb64(sig.ed25519), message, pub.ed25519)
      && ml_dsa65.verify(unb64(sig.mldsa65), message, pub.mldsa65)
  } catch {
    return false
  }
}

