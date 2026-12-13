// Dewly's photo fill-in. The app sends one to three photos of a product (front, back, side); Claude reads the
// label and this function returns its name, brand, kind, size, ingredients and a few printed facts. Nothing is
// saved here except the monthly count: the app fills its form, and the person checks it and saves.
//
// Secrets (supabase/functions/.env locally, `supabase secrets set` in the cloud):
//   ANTHROPIC_API_KEY        required (shared with Manna)
//   DEWLY_MODEL              default claude-opus-5-5
//   DEWLY_AI_MONTHLY_LIMIT   reads per person per month, default 60
//   DEWLY_AI_UNLIMITED       comma-separated user ids or emails that are counted but never refused
import Anthropic from 'npm:@anthropic-ai/sdk@1'
import { createClient } from 'npm:@supabase/supabase-js@2'
import { clean, content, SCHEMA, SYSTEM, type ImageType, type Shot } from './prompt.ts'

const MODEL = Deno.env.get('DEWLY_MODEL') ?? 'claude-opus-5-5'
const KEY = Deno.env.get('ANTHROPIC_API_KEY')
const TYPES: ImageType[] = ['image/jpeg', 'image/png', 'image/webp']
const MAX_B64 = 5_000_000 // per photo; the app sends ~1440px JPEGs, far smaller
// models that take the server-side refusal fallback (others would reject the parameter)
const FALLBACKS = /^claude-(opus-5|fable-5|mythos-5|sonnet-5-5)/.test(MODEL)

const LIMIT = (() => {
  const n = Number(Deno.env.get('DEWLY_AI_MONTHLY_LIMIT') ?? '')
  return Number.isInteger(n) && n > 0 ? n : 60
})()
const UNLIMITED = (Deno.env.get('DEWLY_AI_UNLIMITED') ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } })

type Who = { id: string; email?: string | null }
type Usage = { used: number; limit: number | null }
const admin = () => createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { db: { schema: 'dewly' } })
const capFor = (who: Who) => (UNLIMITED.some((u) => [who.id.toLowerCase(), (who.email ?? '').toLowerCase()].includes(u)) ? null : LIMIT)

/** Count one read. Returns the usage, or null when it would go over the cap. */
async function spend(who: Who, units: number): Promise<Usage | null> {
  const cap = capFor(who)
  const { data, error } = await admin().rpc('use_ai', { p_user: who.id, p_units: units, p_cap: units > 0 ? cap : null })
  if (error) throw new Error(`usage: ${error.message}`)
  return data === -1 ? null : { used: Number(data), limit: cap }
}
const refund = (who: Who) => spend(who, -1).catch((e) => console.error('refund failed', e))

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS })
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405)

  const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
    global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } },
  })
  const { data: auth } = await sb.auth.getUser()
  const who = auth?.user
  if (!who) return json({ error: 'Please sign in again.' }, 401)
  if (!KEY) return json({ error: 'Photo fill-in isn’t set up yet: add ANTHROPIC_API_KEY to the function’s secrets.' }, 503)

  let body: { images?: { media_type?: string; data?: string }[] }
  try {
    body = await req.json()
  } catch {
    return json({ error: 'Bad request' }, 400)
  }
  const images = Array.isArray(body?.images) ? body.images : []
  if (!images.length || images.length > 3) return json({ error: 'Send one to three photos.' }, 400)
  const shots: Shot[] = []
  for (const i of images) {
    const type = TYPES.find((t) => t === i?.media_type)
    if (!type || typeof i.data !== 'string' || !i.data || i.data.length > MAX_B64) return json({ error: 'One of those photos is too big or not a picture I can read.' }, 400)
    shots.push({ media_type: type, data: i.data })
  }

  // count it before Claude is asked; over the limit costs nothing
  let usage: Usage | null
  try {
    usage = await spend(who, 1)
  } catch (e) {
    console.error(e)
    return json({ error: 'Couldn’t check your photo reads just now. Try again in a moment.' }, 502)
  }
  if (!usage) return json({ error: `You’ve used this month’s ${capFor(who)} photo reads. Fill it in by hand for now; they come back on the 1st.` }, 429)

  // anything that goes wrong from here gives the read back
  try {
    const client = new Anthropic({ apiKey: KEY })
    const res = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      system: SYSTEM,
      output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
      messages: [{ role: 'user', content: content(shots) }],
      // if a safety check declines, the API retries on a fallback model inside the same call
      ...(FALLBACKS ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' } : {}),
    })
    if (res.stop_reason === 'refusal' || res.stop_reason === 'max_tokens') {
      console.error('dewly-analyze stopped:', res.stop_reason, res.stop_details ?? '')
      await refund(who)
      return json({ error: 'Couldn’t read that photo. Fill it in by hand, or try a clearer one.' }, 502)
    }
    const block = res.content.find((b) => b.type === 'text')
    let raw: unknown = null
    try {
      raw = block && block.type === 'text' ? JSON.parse(block.text) : null
    } catch {
      raw = null
    }
    const product = clean(raw)
    if (!product) {
      await refund(who)
      return json({ error: 'Couldn’t read that photo. Fill it in by hand, or try a clearer one.' }, 502)
    }
    // nothing readable isn't worth counting
    if (!product.found) await refund(who)
    return json({ product, usage: product.found ? usage : { ...usage, used: Math.max(0, usage.used - 1) } })
  } catch (e) {
    if (e instanceof Anthropic.APIError) console.error('anthropic', e.status, e.message)
    else console.error(e)
    await refund(who)
    return json({ error: 'Couldn’t read the photo just now. Try again in a moment.' }, 502)
  }
})
