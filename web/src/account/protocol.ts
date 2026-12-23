// The device side of the VaultSpec account protocol (spec/account.md): key derivation, envelopes, recovery key
// text and identity keys. Pure JavaScript (noble), so it runs the same in browsers, Node, extensions and Tauri.
// Must match the Rust reference in core/; the tests check every value against spec/account-vectors.json.
import { gcm } from "@noble/ciphers/aes.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { randomBytes } from "@noble/hashes/utils.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";

export { randomBytes };

const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function unb64(text: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error("Invalid base64url");
  const s = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) { out.set(p, i); i += p.length; }
  return out;
};

const hkdf32 = (ikm: Uint8Array, info: string) => hkdf(sha256, ikm, new Uint8Array(32), enc.encode(info), 32);

/** §3.1: the cost every client passes to OPAQUE. */
export const keyStretching = { "argon2id-custom": { memory: 65536, iterations: 3, parallelism: 4 } } as const;

/** §3.2: from OPAQUE's export key (base64url, as the OPAQUE library returns it). */
export const encKey = (exportKey: string) => hkdf32(unb64(exportKey), "vsa:v1:enc");
/** §5.2 */
export const recoveryAuthKey = (recoveryKey: Uint8Array) => hkdf32(recoveryKey, "vsa:v1:recovery-auth");

// ----- envelopes (AES-256-GCM)

export type Envelope = { v: 1; n: string; c: string };

export function seal(key: Uint8Array, plaintext: Uint8Array, aad: string, nonce: Uint8Array = randomBytes(12)): Envelope {
  return { v: 1, n: b64(nonce), c: b64(gcm(key, nonce, enc.encode(aad)).encrypt(plaintext)) };
}

/** Throws if the key, the AAD or the ciphertext is wrong. */
export function open(key: Uint8Array, envelope: Envelope, aad: string): Uint8Array {
  if (envelope.v !== 1) throw new Error("Unsupported envelope version");
  return gcm(key, unb64(envelope.n), enc.encode(aad)).decrypt(unb64(envelope.c));
}

export const aad = {
  password: (accountId: string) => `vsa:v1:account-key:password:${accountId}`,
  recovery: (accountId: string) => `vsa:v1:account-key:recovery:${accountId}`,
  identity: (accountId: string) => `vsa:v1:identity:${accountId}`,
  product: (product: string, accountId: string) => `vsa:v1:product-key:${product}:${accountId}`,
  addressKey: (addressId: string) => `vsa:v1:address-key:${addressId}`,
};

// ----- recovery key text (§5.2)

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** 52 base32 characters (the last carries 4 zero bits) in groups of 4. */
export function recoveryKeyText(key: Uint8Array): string {
  if (key.length !== 32) throw new Error("A recovery key is 32 bytes");
  let bits = 0, value = 0, out = "";
  for (const byte of key) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) { out += ALPHABET[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  out += ALPHABET[(value << (5 - bits)) & 31];
  return out.match(/.{1,4}/g)!.join("-");
}

/** Ignores case, spaces and dashes. Returns null for anything that isn't a valid recovery key. */
export function parseRecoveryKey(text: string): Uint8Array | null {
  const clean = text.replace(/[\s-]/g, "").toUpperCase();
  if (clean.length !== 52) return null;
  const out = new Uint8Array(32);
  let bits = 0, value = 0, i = 0;
  for (const ch of clean) {
    const v = ALPHABET.indexOf(ch);
    if (v < 0) return null;
    value = ((value << 5) | v) & 0xfff;
    bits += 5;
    if (bits >= 8) { out[i++] = (value >>> (bits - 8)) & 0xff; bits -= 8; }
  }
  if ((value & ((1 << bits) - 1)) !== 0) return null; // the 4 padding bits must be zero
  return out;
}

// ----- identity keys (§5.3)

export interface IdentitySeeds { ed25519: Uint8Array; mldsa65: Uint8Array }
export interface IdentityPublic { v: 1; ed25519: string; mldsa65: string }
export interface HybridSignature { v: 1; ed25519: string; mldsa65: string }

export const newIdentity = (): IdentitySeeds => ({ ed25519: randomBytes(32), mldsa65: randomBytes(32) });

function identityKeys(seeds: IdentitySeeds) {
  return { edPublic: ed25519.getPublicKey(seeds.ed25519), ml: ml_dsa65.keygen(seeds.mldsa65) };
}

export function identityPublic(seeds: IdentitySeeds): IdentityPublic {
  const { edPublic, ml } = identityKeys(seeds);
  return { v: 1, ed25519: b64(edPublic), mldsa65: b64(ml.publicKey) };
}

/** Ed25519 plus deterministic ML-DSA-65 with an empty context, as in Pass protocol §5. */
export function identitySign(seeds: IdentitySeeds, message: Uint8Array): HybridSignature {
  const { ml } = identityKeys(seeds);
  return {
    v: 1,
    ed25519: b64(ed25519.sign(message, seeds.ed25519)),
    mldsa65: b64(ml_dsa65.sign(message, ml.secretKey, { extraEntropy: false })),
  };
}

export function identityVerify(pub: IdentityPublic, message: Uint8Array, sig: HybridSignature): boolean {
  try {
    return ed25519.verify(unb64(sig.ed25519), message, unb64(pub.ed25519))
      && ml_dsa65.verify(unb64(sig.mldsa65), message, unb64(pub.mldsa65));
  } catch {
    return false;
  }
}

export const signupMessage = (accountId: string, pub: IdentityPublic) =>
  concat(enc.encode(`vsa:v1:identity:${accountId}:`), unb64(pub.ed25519), unb64(pub.mldsa65));

export function sealIdentity(seeds: IdentitySeeds, accountKey: Uint8Array, accountId: string): Envelope {
  return seal(accountKey, enc.encode(JSON.stringify({ v: 1, ed25519: b64(seeds.ed25519), mldsa65: b64(seeds.mldsa65) })), aad.identity(accountId));
}

export function openIdentity(envelope: Envelope, accountKey: Uint8Array, accountId: string): IdentitySeeds {
  const json = JSON.parse(dec.decode(open(accountKey, envelope, aad.identity(accountId))));
  if (json.v !== 1) throw new Error("Unsupported identity version");
  return { ed25519: unb64(json.ed25519), mldsa65: unb64(json.mldsa65) };
}

// ----- what the device makes at sign-up (§4.1 step 3)

export interface NewAccountKeys {
  accountKey: Uint8Array;
  recoveryKey: Uint8Array;
  identity: IdentitySeeds;
}

export const newAccountKeys = (): NewAccountKeys => ({ accountKey: randomBytes(32), recoveryKey: randomBytes(32), identity: newIdentity() });

/** The sealed values sent with /signup/finish and /upgrade/finish. */
export function signupKeys(keys: NewAccountKeys, accountId: string, exportKey: string) {
  const pub = identityPublic(keys.identity);
  return {
    passwordSlot: seal(encKey(exportKey), keys.accountKey, aad.password(accountId)),
    recoverySlot: seal(keys.recoveryKey, keys.accountKey, aad.recovery(accountId)),
    recoveryAuthKey: b64(recoveryAuthKey(keys.recoveryKey)),
    identityPublic: pub,
    identityPrivate: sealIdentity(keys.identity, keys.accountKey, accountId),
    identitySignature: identitySign(keys.identity, signupMessage(accountId, pub)),
  };
}

// ----- sign-up proof of work

/** Finds a nonce so that SHA-256(challenge ":" nonce) starts with [bits] zero bits. */
export function solveChallenge(challenge: string, bits: number): string {
  const prefix = enc.encode(`${challenge}:`);
  for (let n = 0; ; n++) {
    const d = sha256(concat(prefix, enc.encode(String(n))));
    let zeros = 0;
    for (const byte of d) {
      if (byte === 0) { zeros += 8; continue; }
      zeros += Math.clz32(byte) - 24;
      break;
    }
    if (zeros >= bits) return String(n);
  }
}

// ----- names (§2), for instant feedback while typing; the server decides

export const DOMAINS = ["vaultspecmail.com", "vaultspec.me"] as const;
export type Domain = (typeof DOMAINS)[number];

export type NameProblem = "too_short" | "too_long" | "bad_character" | "bad_start" | "bad_end" | "double_separator" | "reserved";

const isSep = (c: string) => c === "." || c === "-" || c === "_";
export const normalizeName = (input: string) => input.trim().toLowerCase();
export const canonical = (name: string) => [...name].filter((c) => !isSep(c)).join("");

/** The format rules only (the reserved list lives on the server). */
export function nameFormatProblem(input: string): Exclude<NameProblem, "reserved"> | null {
  const name = normalizeName(input);
  const chars = [...name];
  if (chars.length < 3) return "too_short";
  if (chars.length > 32) return "too_long";
  if (!chars.every((c) => /^[a-z0-9]$/.test(c) || isSep(c))) return "bad_character";
  if (!/^[a-z]$/.test(chars[0])) return "bad_start";
  if (!/^[a-z0-9]$/.test(chars[chars.length - 1])) return "bad_end";
  for (let i = 1; i < chars.length; i++) if (isSep(chars[i - 1]) && isSep(chars[i])) return "double_separator";
  if (canonical(name).length < 3) return "too_short";
  return null;
}

export const nameProblemText: Record<NameProblem, string> = {
  too_short: "Use at least 3 letters or digits.",
  too_long: "Use 32 characters or fewer.",
  bad_character: "Use only letters a–z, digits, and . - _",
  bad_start: "Start with a letter.",
  bad_end: "End with a letter or digit.",
  double_separator: "Don't put . - _ next to each other.",
  reserved: "That name is reserved.",
};

export const bytesToText = (b: Uint8Array) => dec.decode(b);
export const textToBytes = (s: string) => enc.encode(s);
