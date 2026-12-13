// deno test supabase/functions/dewly-analyze/prompt.test.ts
import { assert, assertEquals } from 'jsr:@std/assert@1'
import { clean, content } from './prompt.ts'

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
