// What Dewly asks Claude about a product photo, the shape it must answer in, and the clean-up of that answer.
// Pure functions only, so they can be tested without Deno or the network.

export const CATEGORIES = ['cleanser', 'toner', 'serum', 'moisturizer', 'sunscreen', 'treatment', 'exfoliant', 'mask', 'oil', 'eye', 'lip', 'other'] as const
export type Category = (typeof CATEGORIES)[number]
export type ImageType = 'image/jpeg' | 'image/png' | 'image/webp'
export type Shot = { media_type: ImageType; data: string }

/** What the app fills in. Empty strings mean "couldn't read it". */
export type Filled = { found: boolean; name: string; brand: string; category: Category; size: string; ingredients: string; notes: string }

/** The JSON schema Claude's answer is held to (structured outputs). */
export const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['found', 'name', 'brand', 'category', 'size', 'ingredients', 'notes'],
  properties: {
    found: { type: 'boolean', description: 'True if the photos show a skincare or personal care product whose label can be read at least in part.' },
    name: { type: 'string', description: 'The product name as printed, without the brand. Empty if unreadable.' },
    brand: { type: 'string', description: 'The brand as printed. Empty if unreadable.' },
    category: { type: 'string', enum: CATEGORIES, description: 'The closest kind. eye = eye cream or eye product; lip = lip care; treatment = targeted treatments such as spot or retinoid products.' },
    size: { type: 'string', description: 'Amount as printed, such as "30 ml" or "50 g". Empty if not shown.' },
    ingredients: { type: 'string', description: 'The full ingredient list exactly as printed, comma separated, only if it is visible. Empty otherwise; never guess.' },
    notes: { type: 'string', description: 'A few short facts printed on the pack that help someone use it: SPF, main actives with their percentage, period after opening (such as 12M), AM or PM directions. One line. Empty if none.' },
  },
} as const

export const SYSTEM = `You read photos of skincare products for Dewly, a simple tracker of the products someone owns and their routine. Read what is printed on the packaging and fill in the fields. Copy names, sizes and ingredients exactly as printed, in the language printed. Never guess ingredients or facts that aren't visible: leave those fields empty. If several photos are given, they show the same product from different sides. If the photos don't show a product, or nothing can be read, set found to false.`

/** The user turn: the photos, then the ask. */
export function content(shots: Shot[]) {
  return [
    ...shots.map((s) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: s.media_type, data: s.data } })),
    { type: 'text' as const, text: shots.length > 1 ? 'These photos show one product. Fill in its details.' : 'Fill in this product’s details.' },
  ]
}

const text = (v: unknown, n: number) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, n) : '')

/** Claude's answer, held to the schema again and cut to what the database accepts. */
export function clean(raw: unknown): Filled | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const name = text(r.name, 80)
  return {
    found: r.found === true && name.length > 0,
    name,
    brand: text(r.brand, 60),
    category: CATEGORIES.includes(r.category as Category) ? (r.category as Category) : 'other',
    size: text(r.size, 40),
    ingredients: text(r.ingredients, 4000),
    notes: text(r.notes, 300),
  }
}
