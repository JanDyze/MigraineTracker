// Dewly's AI helpers. Three tasks, each counted once against a monthly allowance and given back if it fails:
//   read     one to three photos of a product; Claude reads the label (name, brand, kind, size, ingredients, facts)
//   lookup   a product's name and brand; Claude searches the web for its details and a picture of it
//   routine  the products on someone's shelf; Claude arranges them into a morning and evening routine
// Nothing is saved here except the monthly count: the app shows the result, and the person checks it and saves.
//
// Secrets (supabase/functions/.env locally, `supabase secrets set` in the cloud):
//   ANTHROPIC_API_KEY        required (shared with Manna)
//   DEWLY_MODEL              default claude-opus-5-5
//   DEWLY_AI_MONTHLY_LIMIT   uses per person per month, default 60
//   DEWLY_AI_UNLIMITED       comma-separated user ids or emails that are counted but never refused
import Anthropic from 'npm:@anthropic-ai/sdk@1'
import { createClient } from 'npm:@supabase/supabase-js@2'
import { findImage } from './image.ts'
import {
  CATEGORIES, clean, cleanFound, cleanRoutine, content, LOOKUP_SYSTEM, LOOKUP_TOOL, lookupAsk, ROUTINE_SYSTEM, routineAsk, routineSchema, SCHEMA, SYSTEM,
  type Category, type ImageType, type ShelfItem, type Shot,
} from './prompt.ts'

const MODEL = Deno.env.get('DEWLY_MODEL') ?? 'claude-opus-5-5'
const KEY = Deno.env.get('ANTHROPIC_API_KEY')
const TYPES: ImageType[] = ['image/jpeg', 'image/png', 'image/webp']
const MAX_B64 = 5_000_000 // per photo; the app sends ~1440px JPEGs, far smaller
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// models that take the server-side refusal fallback (others would reject the parameter)
const FALLBACKS = /^claude-(opus-5|fable-5|mythos-5|sonnet-5-5)/.test(MODEL)
const fallback = FALLBACKS ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}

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

/** Count one use. Returns the usage, or null when it would go over the cap. */
async function spend(who: Who, units: number): Promise<Usage | null> {
  const cap = capFor(who)
  const { data, error } = await admin().rpc('use_ai', { p_user: who.id, p_units: units, p_cap: units > 0 ? cap : null })
  if (error) throw new Error(`usage: ${error.message}`)
  return data === -1 ? null : { used: Number(data), limit: cap }
}
const refund = (who: Who) => spend(who, -1).catch((e) => console.error('refund failed', e))
const minus = (u: Usage): Usage => ({ ...u, used: Math.max(0, u.used - 1) })

/** A task's answer, or a failure with the message to show (the use is given back). */
type Outcome = { ok: true; body: Record<string, unknown>; counted: boolean } | { ok: false; error: string }
type Body = Record<string, unknown>

const str = (v: unknown, n: number) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, n) : '')

/** The first text block of a structured-output answer, parsed. */
function parsed(res: Anthropic.Beta.BetaMessage): unknown {
  const block = res.content.find((b) => b.type === 'text')
  try {
    return block && block.type === 'text' ? JSON.parse(block.text) : null
  } catch {
    return null
  }
}

// ───────────────────────────────────────────── read: photos of the label

function readInput(body: Body): Shot[] | string {
  const images = Array.isArray(body.images) ? body.images : []
  if (!images.length || images.length > 3) return 'Send one to three photos.'
  const shots: Shot[] = []
  for (const i of images as { media_type?: unknown; data?: unknown }[]) {
    const type = TYPES.find((t) => t === i?.media_type)
    if (!type || typeof i.data !== 'string' || !i.data || i.data.length > MAX_B64) return 'One of those photos is too big or not a picture I can read.'
    shots.push({ media_type: type, data: i.data })
  }
  return shots
}

async function read(client: Anthropic, shots: Shot[]): Promise<Outcome> {
  const fail = { ok: false as const, error: 'Couldn’t read that photo. Fill it in by hand, or try a clearer one.' }
  const res = await client.beta.messages.create({
    model: MODEL,
    max_tokens: 16000,
    system: SYSTEM,
    output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
    messages: [{ role: 'user', content: content(shots) }],
    // if a safety check declines, the API retries on a fallback model inside the same call
    ...fallback,
  })
  if (res.stop_reason === 'refusal' || res.stop_reason === 'max_tokens') {
    console.error('read stopped:', res.stop_reason, res.stop_details ?? '')
    return fail
  }
  const product = clean(parsed(res))
  if (!product) return fail
  // nothing readable isn't worth counting
  return { ok: true, body: { product }, counted: product.found }
}

// ───────────────────────────────────────────── lookup: search the web

function lookupInput(body: Body) {
  const name = str(body.name, 80)
  if (!name) return 'Give the product a name first.'
  return { name, brand: str(body.brand, 60), size: str(body.size, 40), image: body.image === true }
}

async function lookup(client: Anthropic, k: ReturnType<typeof lookupInput> & object): Promise<Outcome> {
  const fail = { ok: false as const, error: 'Couldn’t search for it just now. Try again in a moment.' }
  const tools = [
    { type: 'web_search_20260318' as const, name: 'web_search' as const, max_uses: 5 },
    { type: 'web_fetch_20260318' as const, name: 'web_fetch' as const, max_uses: 3 },
    LOOKUP_TOOL,
  ]
  const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: 'user', content: lookupAsk(k) }]
  let container: string | undefined
  let nudged = false
  let input: unknown = null
  // web searches run on Anthropic's side; a long turn pauses and is resumed by sending it back as it is
  for (let turn = 0; turn < 6; turn++) {
    const res = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      system: LOOKUP_SYSTEM,
      tools,
      tool_choice: { type: 'auto' },
      output_config: { effort: 'low' },
      messages,
      ...(container ? { container } : {}),
      ...fallback,
    })
    if (res.container?.id) container = res.container.id
    const call = res.content.find((b) => b.type === 'tool_use' && b.name === LOOKUP_TOOL.name)
    if (call && call.type === 'tool_use') {
      input = call.input
      break
    }
    if (res.stop_reason === 'refusal' || res.stop_reason === 'max_tokens') {
      console.error('lookup stopped:', res.stop_reason, res.stop_details ?? '')
      return fail
    }
    messages.push({ role: 'assistant', content: res.content })
    if (res.stop_reason === 'pause_turn') continue
    // finished without handing in its findings: ask once
    if (nudged) break
    nudged = true
    messages.push({ role: 'user', content: `Now call ${LOOKUP_TOOL.name} with what you found (found false if you couldn't find it).` })
  }
  const found = cleanFound(input)
  if (!found) return fail
  if (!found.found) return { ok: true, body: { product: found, image: null }, counted: false }
  const image = k.image ? await findImage(found.image_url, found.source_url) : null
  return { ok: true, body: { product: found, image }, counted: true }
}

// ───────────────────────────────────────────── routine: arrange the shelf

function routineInput(body: Body): ShelfItem[] | string {
  const list = Array.isArray(body.products) ? body.products : []
  if (list.length < 1) return 'Add a product or two to your shelf first.'
  if (list.length > 40) return 'That’s more products than I can arrange at once.'
  const items: ShelfItem[] = []
  for (const p of list as Record<string, unknown>[]) {
    const id = typeof p?.id === 'string' && UUID.test(p.id) ? p.id : ''
    const name = str(p?.name, 80)
    if (!id || !name) return 'One of those products is missing its name.'
    items.push({
      id,
      name,
      brand: str(p.brand, 60) || null,
      category: CATEGORIES.includes(p.category as Category) ? (p.category as Category) : 'other',
      notes: str(p.notes, 200) || null,
      ingredients: str(p.ingredients, 300) || null,
    })
  }
  return items
}

async function routine(client: Anthropic, items: ShelfItem[]): Promise<Outcome> {
  const fail = { ok: false as const, error: 'Couldn’t put a routine together just now. Try again in a moment.' }
  const ids = items.map((p) => p.id)
  const res = await client.beta.messages.create({
    model: MODEL,
    max_tokens: 16000,
    system: ROUTINE_SYSTEM,
    output_config: { effort: 'medium', format: { type: 'json_schema', schema: routineSchema(ids) } },
    messages: [{ role: 'user', content: routineAsk(items) }],
    ...fallback,
  })
  if (res.stop_reason === 'refusal' || res.stop_reason === 'max_tokens') {
    console.error('routine stopped:', res.stop_reason, res.stop_details ?? '')
    return fail
  }
  const r = cleanRoutine(parsed(res), ids)
  return r ? { ok: true, body: { routine: r }, counted: true } : fail
}

// ─────────────────────────────────────────────

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS })
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405)

  const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
    global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } },
  })
  const { data: auth } = await sb.auth.getUser()
  const who = auth?.user
  if (!who) return json({ error: 'Please sign in again.' }, 401)
  if (!KEY) return json({ error: 'The AI helpers aren’t set up yet: add ANTHROPIC_API_KEY to the function’s secrets.' }, 503)

  let body: Body
  try {
    body = await req.json()
    if (!body || typeof body !== 'object') throw new Error()
  } catch {
    return json({ error: 'Bad request' }, 400)
  }
  const task = body.task ?? 'read'
  let run: (client: Anthropic) => Promise<Outcome>
  if (task === 'read') {
    const shots = readInput(body)
    if (typeof shots === 'string') return json({ error: shots }, 400)
    run = (c) => read(c, shots)
  } else if (task === 'lookup') {
    const k = lookupInput(body)
    if (typeof k === 'string') return json({ error: k }, 400)
    run = (c) => lookup(c, k)
  } else if (task === 'routine') {
    const items = routineInput(body)
    if (typeof items === 'string') return json({ error: items }, 400)
    run = (c) => routine(c, items)
  } else {
    return json({ error: 'Unknown task' }, 400)
  }

  // count it before Claude is asked; over the limit costs nothing
  let usage: Usage | null
  try {
    usage = await spend(who, 1)
  } catch (e) {
    console.error(e)
    return json({ error: 'Couldn’t check your AI allowance just now. Try again in a moment.' }, 502)
  }
  if (!usage) return json({ error: `You’ve used this month’s ${capFor(who)} AI fill-ins. Fill it in by hand for now; they come back on the 1st.` }, 429)

  // anything that goes wrong from here gives the use back
  try {
    const out = await run(new Anthropic({ apiKey: KEY }))
    if (!out.ok) {
      await refund(who)
      return json({ error: out.error }, 502)
    }
    if (!out.counted) await refund(who)
    return json({ ...out.body, usage: out.counted ? usage : minus(usage) })
  } catch (e) {
    if (e instanceof Anthropic.APIError) console.error('anthropic', e.status, e.message)
    else console.error(e)
    await refund(who)
    return json({ error: 'The AI helper didn’t answer just now. Try again in a moment.' }, 502)
  }
})
