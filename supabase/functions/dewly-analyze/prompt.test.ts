// deno test supabase/functions/dewly-analyze/prompt.test.ts
import { assert, assertEquals } from 'jsr:@std/assert@1'
import { clean, cleanFound, cleanRoutine, content, routineAsk, routineSchema } from './prompt.ts'

Deno.test('content: every photo, then the ask', () => {
  const c = content([
    { media_type: 'image/jpeg', data: 'AAA' },
    { media_type: 'image/jpeg', data: 'BBB' },
  ])
  assertEquals(c.map((b) => b.type), ['image', 'image', 'text'])
  const last = c[2]
  assert(last.type === 'text' && last.text.includes('one product'))
})

Deno.test('clean: trims, cuts to size, and keeps only known kinds', () => {
  const r = clean({ found: true, name: '  Hydrating   Serum ', brand: 'Glow Co', category: 'essence', size: '30 ml', ingredients: 'Aqua, Glycerin', notes: 'x'.repeat(500) })!
  assertEquals(r.name, 'Hydrating Serum')
  assertEquals(r.category, 'other')
  assertEquals(r.notes.length, 300)
  assert(r.found)
})

Deno.test('clean: found needs a name, and garbage is null', () => {
  assertEquals(clean({ found: true, name: '', category: 'serum' })!.found, false)
  assertEquals(clean(null), null)
})

Deno.test('cleanFound: keeps https links only', () => {
  const r = cleanFound({ found: true, name: 'Serum', category: 'serum', source_url: 'https://brand.com/serum', image_url: 'http://brand.com/a.jpg' })!
  assertEquals(r.source_url, 'https://brand.com/serum')
  assertEquals(r.image_url, '')
  assertEquals(cleanFound({ found: true, name: 'x', image_url: 'javascript:alert(1)' })!.image_url, '')
})

Deno.test('routineSchema: product ids limited to the shelf, plus none', () => {
  const s = routineSchema(['a', 'b'])
  assertEquals(s.properties.steps.items.properties.product_id.enum, ['a', 'b', ''])
})

Deno.test('cleanRoutine: drops unknown slots, unknown products and bad days', () => {
  const r = cleanRoutine({
    summary: 'Simple.',
    steps: [
      { slot: 'am', label: 'Cleanse', product_id: 'a', days: [] },
      { slot: 'noon', label: 'Nap', product_id: 'a', days: [1] },
      { slot: 'pm', label: 'Retinal', product_id: 'zzz', days: [1, 1, 3, 9] },
      { slot: 'pm', label: '', product_id: 'b', days: [1] },
    ],
  }, ['a', 'b'])!
  assertEquals(r.steps.length, 2)
  assertEquals(r.steps[0].days, [0, 1, 2, 3, 4, 5, 6])
  assertEquals(r.steps[1].product_id, '')
  assertEquals(r.steps[1].days, [1, 3])
  assertEquals(cleanRoutine({ steps: [] }, ['a']), null)
})

Deno.test('routineAsk: one line per product with its id', () => {
  const a = routineAsk([{ id: 'p1', name: 'Gel', brand: 'B', category: 'cleanser', notes: null, ingredients: 'x'.repeat(900) }])
  assert(a.includes('id p1: Gel (B), cleanser'))
  assert(a.length < 500)
})
