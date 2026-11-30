// The monthly KATY limit. Counted with the service role in manna.use_ai before Claude is called.
//   MANNA_AI_MONTHLY_LIMIT  units per person per month (a message is 1, plus 1 per photo). Default 100.
//   MANNA_AI_UNLIMITED      comma-separated user ids or emails that are counted but never refused.
import { createClient } from 'npm:@supabase/supabase-js@2'

const LIMIT = (() => {
  const raw = Deno.env.get('MANNA_AI_MONTHLY_LIMIT')
  if (raw == null || raw.trim() === '') return 100
  const n = Number(raw)
  if (Number.isInteger(n) && n > 0) return n
  console.warn(`MANNA_AI_MONTHLY_LIMIT "${raw}" is not a positive whole number; using 100`)
  return 100
})()
const UNLIMITED = (Deno.env.get('MANNA_AI_UNLIMITED') ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)

export type Usage = { used: number; limit: number | null }
type Who = { id: string; email?: string | null }

const admin = () => createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { db: { schema: 'manna' } })

/** This person's monthly cap, or null when they're on the allowlist. */
export function capFor(who: Who): number | null {
  const me = [who.id.toLowerCase(), (who.email ?? '').toLowerCase()]
  return UNLIMITED.some((u) => me.includes(u)) ? null : LIMIT
}

/** Count one message and its photos. Returns the usage, or null when it would go over the cap. */
export async function spend(who: Who, photos: number): Promise<Usage | null> {
  const cap = capFor(who)
  const { data, error } = await admin().rpc('use_ai', { p_user: who.id, p_messages: 1, p_photos: photos, p_cap: cap })
  if (error) throw new Error(`usage: ${error.message}`)
  return data === -1 ? null : { used: Number(data), limit: cap }
}

/** Give a message back when Claude couldn't answer it. */
export async function refund(who: Who, photos: number) {
  const { error } = await admin().rpc('use_ai', { p_user: who.id, p_messages: -1, p_photos: -photos, p_cap: null })
  if (error) console.error('usage refund failed:', error.message)
}

/** The day the limit resets: the 1st of next month, Manila time (YYYY-MM-DD). */
export function resetsOn(now = new Date()): string {
  const manila = new Date(now.getTime() + 8 * 3600_000)
  return new Date(Date.UTC(manila.getUTCFullYear(), manila.getUTCMonth() + 1, 1)).toISOString().slice(0, 10)
}

/** What the person has used so far this month, without counting anything. */
export async function current(who: Who): Promise<Usage> {
  const cap = capFor(who)
  const manila = new Date(Date.now() + 8 * 3600_000)
  const month = `${manila.toISOString().slice(0, 7)}-01`
  const { data, error } = await admin().from('ai_usage').select('units').eq('user_id', who.id).eq('month', month).maybeSingle()
  if (error) console.error('usage read failed:', error.message)
  return { used: Number(data?.units ?? 0), limit: cap }
}
