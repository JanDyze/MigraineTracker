import { describe, expect, it } from 'vitest'
import { INSTRUCTIONS, SERVER } from './mcp.ts'
import { MANAGE_TOOLS } from './manage.ts'
import { TOOLS } from './tools.ts'

describe('the connector', () => {
  it('reports 0.6.0', () => expect(SERVER.version).toBe('0.6.0'))
  it('tells Claude about the new tools, and they exist', () => {
    const all = new Set([...TOOLS, ...MANAGE_TOOLS].map((t) => t.name))
    for (const name of ['update_entries', 'skip_bill']) {
      expect(INSTRUCTIONS).toContain(name)
      expect(all.has(name)).toBe(true)
    }
    expect(INSTRUCTIONS).toContain('compact: true')
    expect(INSTRUCTIONS).toContain('with_people')
    expect(INSTRUCTIONS).toContain('(with compact: true, a short line each, without items, and up to 500, for long reviews)')
  })
})
