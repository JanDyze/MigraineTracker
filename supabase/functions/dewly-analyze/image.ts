// Fetching a product picture that Claude found online. The address comes from a web page, so it is treated as
// untrusted: https only, public host names only (no IP addresses or local names), a few redirects at most, each
// checked again, a short timeout, and only small JPEG, PNG or WebP files come back.
import type { ImageType, Shot } from './prompt.ts'

const TYPES: ImageType[] = ['image/jpeg', 'image/png', 'image/webp']
const MAX_IMAGE = 5_000_000 // bytes
const MAX_PAGE = 1_500_000 // bytes of HTML read when looking for og:image
const TIMEOUT = 8000

/** The URL if it is safe to fetch from the function, else null. */
export function safeUrl(raw: string, base?: string): URL | null {
  let u: URL
  try {
    u = new URL(raw, base)
  } catch {
    return null
  }
  if (u.protocol !== 'https:' || u.username || u.password) return null
  if (u.port && u.port !== '443') return null
  const h = u.hostname.toLowerCase().replace(/\.$/, '')
  if (!h.includes('.')) return null // single-label names are local
  if (h.startsWith('[') || /^[\d.]+$/.test(h) || /^0x/i.test(h)) return null // IP literals
  if (/(^|\.)(localhost|local|internal|intranet|lan|home|corp|arpa)$/.test(h)) return null
  if (/(^|\.)(supabase\.co|supabase\.in|supabase\.internal)$/.test(h)) return null
  return u
}

/** The og:image (or twitter:image) address in a page, if any. */
export function ogImage(html: string): string {
  for (const key of ['og:image:secure_url', 'og:image', 'twitter:image']) {
    const k = key.replace(/[.:]/g, (c) => `\\${c}`)
    const a = new RegExp(`<meta[^>]+(?:property|name)=["']${k}["'][^>]*content=["']([^"']+)["']`, 'i').exec(html)
    const b = new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["']${k}["']`, 'i').exec(html)
    const m = a?.[1] ?? b?.[1]
    if (m) return m.replace(/&amp;/g, '&').trim()
  }
  return ''
}

/** GET with every redirect checked by safeUrl. */
async function get(url: URL, accept: string): Promise<Response | null> {
  let at = url
  for (let hop = 0; hop < 4; hop++) {
    const res = await fetch(at, { redirect: 'manual', headers: { Accept: accept, 'User-Agent': 'Mozilla/5.0 (compatible; DewlyBot/1.0)' }, signal: AbortSignal.timeout(TIMEOUT) })
    if (res.status >= 300 && res.status < 400) {
      const next = safeUrl(res.headers.get('location') ?? '', at.href)
      await res.body?.cancel()
      if (!next) return null
      at = next
      continue
    }
    if (!res.ok) {
      await res.body?.cancel()
      return null
    }
    return res
  }
  return null
}

/** Reads at most `max` bytes of a body: null if it is longer, or just the start of it when `cut`. */
async function readCapped(res: Response, max: number, cut = false): Promise<Uint8Array | null> {
  const declared = Number(res.headers.get('content-length') ?? '')
  if (declared > max && !cut) {
    await res.body?.cancel()
    return null
  }
  const reader = res.body?.getReader()
  if (!reader) return null
  const parts: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > max) {
      await reader.cancel()
      if (!cut) return null
      size -= value.length
      break
    }
    parts.push(value)
  }
  const out = new Uint8Array(size)
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

function base64(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}

async function image(url: URL): Promise<Shot | null> {
  const res = await get(url, 'image/jpeg,image/png,image/webp;q=0.9')
  if (!res) return null
  const type = TYPES.find((t) => (res.headers.get('content-type') ?? '').toLowerCase().startsWith(t))
  if (!type) {
    await res.body?.cancel()
    return null
  }
  const bytes = await readCapped(res, MAX_IMAGE)
  return bytes && bytes.length > 500 ? { media_type: type, data: base64(bytes) } : null
}

/** A picture of the product: the one Claude named, else the page's og:image. Never throws. */
export async function findImage(imageUrl: string, pageUrl: string): Promise<Shot | null> {
  try {
    const direct = imageUrl ? safeUrl(imageUrl) : null
    if (direct) {
      const shot = await image(direct)
      if (shot) return shot
    }
    const page = pageUrl ? safeUrl(pageUrl) : null
    if (!page) return null
    const res = await get(page, 'text/html')
    if (!res || !(res.headers.get('content-type') ?? '').includes('html')) {
      await res?.body?.cancel()
      return null
    }
    const bytes = await readCapped(res, MAX_PAGE, true)
    if (!bytes) return null
    const og = safeUrl(ogImage(new TextDecoder().decode(bytes)), page.href)
    return og ? await image(og) : null
  } catch (e) {
    console.error('image fetch', e instanceof Error ? e.message : e)
    return null
  }
}
