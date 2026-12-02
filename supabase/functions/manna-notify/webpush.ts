// Web Push with nothing but WebCrypto and fetch: the VAPID signature (RFC 8292) and the message encryption
// (RFC 8291, "aes128gcm" from RFC 8188). Runs the same in Deno and in Node, so it can be tested outside Supabase.
//
// Keys: `npx web-push generate-vapid-keys` prints a public key (65-byte P-256 point) and a private key (32 bytes),
// both base64url. They go in the function's secrets as VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY; the app subscribes
// with the public one. Changing them strands every subscription, so make them once.

const enc = new TextEncoder()

export function b64uEncode(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function b64uDecode(s: string): Uint8Array {
  const t = s.trim().replace(/-/g, '+').replace(/_/g, '/')
  const bin = atob(t + '='.repeat((4 - (t.length % 4)) % 4))
  return Uint8Array.from(bin, (c) => c.charCodeAt(0))
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

export type Vapid = { publicKey: string; privateKey: string; subject: string }
export type Subscription = { endpoint: string; p256dh: string; auth: string }

// ---------------------------------------------------------------- VAPID

let signer: { pub: string; key: Promise<CryptoKey> } | null = null

function signingKey(v: Vapid): Promise<CryptoKey> {
  if (signer?.pub === v.publicKey) return signer.key
  const pub = b64uDecode(v.publicKey)
  if (pub.length !== 65 || pub[0] !== 4) throw new Error('VAPID_PUBLIC_KEY should be an uncompressed P-256 public key, base64url')
  const jwk = { kty: 'EC', crv: 'P-256', x: b64uEncode(pub.slice(1, 33)), y: b64uEncode(pub.slice(33)), d: v.privateKey.trim(), ext: true }
  const key = crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'])
  signer = { pub: v.publicKey, key }
  return key
}

/** The Authorization header for one push service: a JWT for its origin, signed with the VAPID key, good for 12 hours. */
export async function vapidAuth(endpoint: string, v: Vapid, now = Date.now()): Promise<string> {
  const part = (o: unknown) => b64uEncode(enc.encode(JSON.stringify(o)))
  const unsigned = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: v.subject })}`
  // WebCrypto's ECDSA signature is already r‖s, which is what a JWT wants
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, await signingKey(v), enc.encode(unsigned)))
  return `vapid t=${unsigned}.${b64uEncode(sig)}, k=${v.publicKey.trim()}`
}

// ---------------------------------------------------------------- encryption

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, bytes: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits'])
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, bytes * 8))
}

/**
 * Encrypt a message for one browser (RFC 8291): a fresh ECDH key and salt each time, one record, no padding.
 * The result is the whole request body: salt, record size, our public key, then the ciphertext.
 */
export async function encrypt(plaintext: Uint8Array, sub: Pick<Subscription, 'p256dh' | 'auth'>): Promise<Uint8Array> {
  const uaPublic = b64uDecode(sub.p256dh)
  const authSecret = b64uDecode(sub.auth)
  if (uaPublic.length !== 65 || authSecret.length !== 16) throw new Error('bad subscription keys')

  const local = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', local.publicKey))
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, [])
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, local.privateKey, 256))

  const ikm = await hkdf(authSecret, shared, concat(enc.encode('WebPush: info\0'), uaPublic, asPublic), 32)
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16)
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12)

  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt'])
  // 0x02 marks the last (and only) record
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, concat(plaintext, new Uint8Array([2]))))

  const header = new Uint8Array(16 + 4 + 1 + 65)
  header.set(salt, 0)
  new DataView(header.buffer).setUint32(16, 4096)
  header[20] = 65
  header.set(asPublic, 21)
  return concat(header, sealed)
}

// ---------------------------------------------------------------- sending

export type PushResult = { ok: boolean; /** the browser unsubscribed: forget this address */ gone: boolean; status: number }

/**
 * Send one message to one browser. `topic` lets a newer message replace one still waiting on an offline phone;
 * `ttl` is how long the push service keeps trying (seconds).
 */
export async function sendPush(
  sub: Subscription,
  message: unknown,
  v: Vapid,
  opts: { ttl?: number; urgency?: 'very-low' | 'low' | 'normal' | 'high'; topic?: string } = {},
): Promise<PushResult> {
  const body = await encrypt(enc.encode(JSON.stringify(message)), sub)
  const headers: Record<string, string> = {
    Authorization: await vapidAuth(sub.endpoint, v),
    'Content-Encoding': 'aes128gcm',
    'Content-Type': 'application/octet-stream',
    TTL: String(opts.ttl ?? 12 * 3600),
    Urgency: opts.urgency ?? 'normal',
  }
  if (opts.topic) headers.Topic = opts.topic.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32)
  try {
    const res = await fetch(sub.endpoint, { method: 'POST', headers, body })
    if (!res.ok) console.warn('manna-notify push', res.status, (await res.text()).slice(0, 200))
    else await res.body?.cancel()
    return { ok: res.ok, gone: res.status === 404 || res.status === 410, status: res.status }
  } catch (e) {
    console.warn('manna-notify push failed', e)
    return { ok: false, gone: false, status: 0 }
  }
}
