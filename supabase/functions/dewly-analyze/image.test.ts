// deno test supabase/functions/dewly-analyze/image.test.ts
import { assertEquals } from 'jsr:@std/assert@1'
import { ogImage, safeUrl } from './image.ts'

Deno.test('safeUrl: public https hosts only', () => {
  for (const bad of ['http://brand.com/a.jpg', 'https://127.0.0.1/a', 'https://[::1]/a', 'https://localhost/a', 'https://intranet/a',
    'https://x.internal/a', 'https://printer.local/a', 'https://u:p@brand.com/a', 'https://brand.com:8443/a', 'https://2130706433/a',
    'https://abc.supabase.co/rest/v1', 'file:///etc/passwd', 'not a url']) {
    assertEquals(safeUrl(bad), null, bad)
  }
  assertEquals(safeUrl('https://cdn.brand.com/p/serum.jpg?w=800')?.hostname, 'cdn.brand.com')
  assertEquals(safeUrl('/img/a.png', 'https://brand.com/p')?.href, 'https://brand.com/img/a.png')
})

Deno.test('ogImage: either attribute order', () => {
  assertEquals(ogImage('<meta property="og:image" content="https://a.com/1.jpg?x=1&amp;y=2">'), 'https://a.com/1.jpg?x=1&y=2')
  assertEquals(ogImage(`<meta content='/2.png' name='twitter:image'/>`), '/2.png')
  assertEquals(ogImage('<title>none</title>'), '')
})
