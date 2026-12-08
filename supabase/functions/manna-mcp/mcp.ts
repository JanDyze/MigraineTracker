// The Model Context Protocol, the small part of it a tools-only server needs: JSON-RPC 2.0 over Streamable HTTP,
// stateless (no sessions, no server-sent events). Each POST carries one message (or a batch) and gets JSON back.
// Spec: https://modelcontextprotocol.io/specification
import { MANAGE_TOOLS } from './manage.ts'
import { type Ctx, TOOLS as EVERYDAY, ToolError } from './tools.ts'

const TOOLS = [...EVERYDAY, ...MANAGE_TOOLS]

export const SERVER = { name: 'manna', title: 'Manna', version: '0.6.0' }
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']

export const INSTRUCTIONS = `These tools read and record one person's Manna: a money journal kept as a faithful steward (Philippine pesos).

Vocabulary, because it is not always the obvious one:
- An entry is any movement of money. Its kind is expense (spending), income, giving (tithes, offerings, missions, helping others; counted apart from spending), transfer (between their own accounts, which changes no totals), or loan money out/in.
- Spending, income and giving can name a place (the store or establishment), a person (who it was spent on, sent to, given to or received from) and others it was with (with_people: "dinner with Mike and MJ" is person Mike, with_people [MJ]), and break the total into items ("Graham nests", qty 13). An item can be without a price ("Utensils"); only priced items count toward the total. Activity → Insights ranks places, people and items from these, so an entry with none of them doesn't show there. list_entries shows them (with compact: true, a short line each, without items, and up to 500, for long reviews); add_entry and update_entry set them; update_entries makes different changes to many entries in one call (up to 100); tag_entries sets the same place or person on many entries at once.
- An entry can have its own picture (shown in the app's lists instead of the store's or the icon): an icon, a store logo, or one of their photos from list_gallery. Photos can't be uploaded through these tools; they add them in the app or by sending them to KATY.
- Accounts are where money sits: cash wallet, GCash/Maya, banks, credit cards (a negative balance is card debt), savings.
- Budgets are a standing monthly limit per spending category. "Per day left" is what can still be spent each remaining day this month.
- The tithe is a share (tithe_percent) of the month's income, or a set amount each month (tithe_fixed_amount) when they chose one; either way it is compared with giving in a "Tithe" category.
- Loans go either way: "owed_to_me" when they lent it, "i_owe" when they borrowed it. What's left is the amount less repayments.
- Splits and IOUs: when an expense is shared ("I paid ₱1,500 for dinner with Mike and MJ, we split it"), record it with add_entry and "split" instead of recording the whole total. Their own share is recorded as spending, and each person who owes them gets a short IOU, listed by list_loans with status "to_settle" (ordinary loans stay under "open"). When someone else paid ("Mike paid my lunch"), split with paid_by records their share as spending (history only) and an IOU they owe Mike. An IOU is paid back with record_loan_payment, made into an ordinary loan with resolve_iou (make_loan), or given up with resolve_iou (let_go: what was left counts as spending, or as giving). A split's amounts can't be changed here; delete the entry (its IOUs go with it) and add it again. Deleting is refused once an IOU has a payment or is settled or let go.
- Bills are recurring: rent, utilities, subscriptions, and regular income such as salary. Paying one moves it to its next due date; skip_bill skips one due date without paying. A bill with payments_left counts down and finishes after the last payment; add_bill with payments_left 0 keeps one that is already fully paid as history. pay_bill with "entry" makes an entry already recorded the payment, and update_entry's "bill" links past payments without moving the schedule.
- Credit cards and pay-later services (Atome, SPayLater) are "card" accounts. Read their negative balance as what's owed ("owed" in account views), and with a credit_limit, "left_to_spend". overview's money.free_to_use is what's in the accounts less what's owed on cards: the honest figure for "how much do I have". A purchase on a card is an expense from the card (its balance goes negative: what's owed); paying the card is a transfer from a bank or e-wallet to the card, never a second expense. A card payment bill (kind "transfer", with to_card) reminds before each installment, and pay_bill records the transfer.
- Goals are savings goals. Adding to one tracks it; if they keep goal money in a savings account, add_to_goal's move_from/move_to also record the transfer there (the app does this by default), so the money stops looking spendable.
- Notes are "KATY's notes": things to remember without moving money. KATY is the app's mascot and companion.
- History-only entries (history_only: true) are past entries the account balances already reflect. They count in totals, budgets, the tithe and loans, but don't change any balance.

Working practice:
- Dates are YYYY-MM-DD in Philippine time. overview reports today's date; use it rather than assuming.
- Start with overview (or get_setup for the exact account and category names; list_accounts and list_categories show hidden ones too). Accounts and categories can be given by name or id; loans, bills, goals, notes and entries by the id the read tools return.
- Listing tools report "truncated". If it is true, narrow the filters instead of treating the list as complete.
- This is someone's private money. Answer what was asked; don't recite balances or loans they didn't ask about.

Full access: these tools can do everything the app can: record and correct entries, set up and change accounts, categories, budgets, bills, people, places, loans, goals and settings, run the month-end check, look at receipt photos, manage connector links, and delete any of these.

Recording:
- A wrong entry is corrected with update_entry. Deleting (delete_entry, delete_account, delete_loan…) is permanent and can change balances, so confirm with the person before any delete, and prefer hiding or closing when they only want something out of the way.
- Record only what the person said happened. If an amount or account is unclear, ask; if they only implied an entry, confirm before saving.
- When the person names an account or category that doesn't exist, the error lists the valid ones: pick the right one or ask, don't guess repeatedly.
- When the person says past entries are just for the record ("don't deduct", "my balances are already right", catching up on earlier days of the month), set history_only on each one. If it's unclear whether a past entry is already reflected in the balance, ask once and keep that answer for the rest of the batch.
- After saving, tell them exactly what was recorded (amount, account, category, date) so a mistake is caught while they are reading.`

type Msg = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> }
type Reply = Record<string, unknown>

const ok = (id: Msg['id'], result: unknown): Reply => ({ jsonrpc: '2.0', id, result })
const fail = (id: Msg['id'], code: number, message: string): Reply => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } })

export function toolList() {
  return TOOLS.map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: {
      title: t.title,
      readOnlyHint: t.readOnly,
      destructiveHint: Boolean(t.destructive),
      idempotentHint: t.readOnly,
      openWorldHint: false,
    },
  }))
}

/** One JSON-RPC message in, one reply out (null for notifications, which get no reply). */
export async function handleMessage(msg: Msg, ctx: () => Promise<Ctx>): Promise<Reply | null> {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return fail(msg?.id, -32600, 'Invalid Request')
  }
  const { id, method, params = {} } = msg
  const isNotification = id === undefined
  if (isNotification) return null // notifications/initialized, notifications/cancelled…

  switch (method) {
    case 'initialize': {
      const asked = String(params.protocolVersion ?? '')
      return ok(id, {
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER,
        instructions: INSTRUCTIONS,
      })
    }
    case 'ping':
      return ok(id, {})
    case 'tools/list':
      return ok(id, { tools: toolList() })
    case 'tools/call': {
      const tool = TOOLS.find((t) => t.name === params.name)
      if (!tool) return fail(id, -32602, `Unknown tool: ${String(params.name)}`)
      const args = (params.arguments ?? {}) as Record<string, unknown>
      if (typeof args !== 'object' || Array.isArray(args)) return fail(id, -32602, 'Tool arguments must be an object.')
      try {
        const result = await tool.run(args, await ctx())
        return ok(id, { content: [{ type: 'text', text: JSON.stringify(result, null, 1) }], structuredContent: result, isError: false })
      } catch (e) {
        // mistakes Claude can fix go back as the tool's answer; anything else is logged and kept vague
        const known = e instanceof ToolError
        if (!known) console.error('manna-mcp', tool.name, e)
        const text = known ? e.message : `Manna couldn't do that just now (${(e as Error).message ?? 'unknown error'}). Try again in a moment.`
        return ok(id, { content: [{ type: 'text', text }], isError: true })
      }
    }
    case 'resources/list':
      return ok(id, { resources: [] })
    case 'prompts/list':
      return ok(id, { prompts: [] })
    default:
      return fail(id, -32601, `Method not found: ${method}`)
  }
}

/** A whole POST body: one message or a batch. Returns the JSON to send, or null for "202 Accepted, no body". */
export async function handleBody(raw: string, ctx: () => Promise<Ctx>): Promise<unknown | null> {
  let body: unknown
  try {
    body = JSON.parse(raw)
  } catch {
    return fail(null, -32700, 'Parse error')
  }
  if (Array.isArray(body)) {
    if (!body.length) return fail(null, -32600, 'Invalid Request')
    const replies = (await Promise.all(body.map((m) => handleMessage(m as Msg, ctx)))).filter(Boolean)
    return replies.length ? replies : null
  }
  return handleMessage(body as Msg, ctx)
}
