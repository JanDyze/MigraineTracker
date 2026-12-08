// What Claude can do with Manna: read the person's money journal and record what they tell it. Every tool works on
// one person's rows (the connector key decides whose), through the small Db interface, so the same code runs against
// Supabase in the Edge Function and against in-memory rows in the tests.
import {
  type Account, type Category, type CategoryKind, type Data, type Debt, type Note, type Settings, type TableName, type Tables, type Tx, type TxItem,
  addDays, balances, cardStatus, debtLeft, debtPaid, daysBetween, dueLabel, endOfMonth, frequencyLabel, goalSaved, isDate, isFix, monthOf, monthPlan,
  moneyPicture, monthTotals, nextDue, round2, shiftMonth, tithe, withinDay,
} from './money.ts'
import { equalShares, iousOf, letGo, makeLoan, saveSplit, splitProblem } from './split.ts'

export interface Db {
  /** Every row of the person's Manna (personal scale: the app loads it all too). */
  load(): Promise<Data>
  insert<T extends TableName>(table: T, row: Partial<Tables[T]>): Promise<Tables[T]>
  update<T extends TableName>(table: T, id: string, patch: Partial<Tables[T]>): Promise<Tables[T]>
  remove(table: TableName, id: string): Promise<void>
  saveSettings(patch: Partial<Settings>): Promise<Settings>
  /** A signed link to a photo in the receipts bucket (an hour), or null. */
  photoUrl(path: string): Promise<string | null>
  removePhoto(path: string): Promise<void>
  links(): Promise<Link[]>
  updateLink(id: string, patch: { label?: string; revoked_at?: string }): Promise<void>
}

export type Link = { id: string; label: string; key_hint: string; created_at: string; last_used_at: string | null; revoked_at: string | null }

export type Ctx = { db: Db; today: string }

/** A mistake Claude can fix and retry: shown to it as the tool's answer, not as a server failure. */
export class ToolError extends Error {}

export type Args = Record<string, unknown>
export type Tool = {
  name: string
  title: string
  description: string
  inputSchema: Record<string, unknown>
  /** reads only; anything else adds or changes rows */
  readOnly: boolean
  /** deletes or revokes something for good */
  destructive?: boolean
  run: (args: Args, ctx: Ctx) => Promise<unknown>
}

// ---------------------------------------------------------------- arguments

export const S = (description: string, extra: Record<string, unknown> = {}) => ({ type: 'string', description, ...extra })
export const N = (description: string, extra: Record<string, unknown> = {}) => ({ type: 'number', description, ...extra })
export const DATE = (description: string) => S(`${description} YYYY-MM-DD.`, { pattern: '^\\d{4}-\\d{2}-\\d{2}$' })
export const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false })

export function text(a: Args, key: string, opts: { required?: boolean; max?: number } = {}): string | null {
  const v = a[key]
  if (v == null || (typeof v === 'string' && !v.trim())) {
    if (opts.required) throw new ToolError(`"${key}" is required.`)
    return null
  }
  if (typeof v !== 'string') throw new ToolError(`"${key}" should be text.`)
  const t = v.trim()
  if (opts.max && t.length > opts.max) throw new ToolError(`"${key}" is too long (${opts.max} characters at most).`)
  return t
}

export function money(a: Args, key: string, opts: { required?: boolean; allowNegative?: boolean } = {}): number | null {
  const v = a[key]
  if (v == null || v === '') {
    if (opts.required) throw new ToolError(`"${key}" is required (pesos).`)
    return null
  }
  const n = typeof v === 'string' ? Number(v.replace(/[,\s₱]/g, '')) : v
  if (typeof n !== 'number' || !Number.isFinite(n)) throw new ToolError(`"${key}" should be a number of pesos.`)
  const r = round2(n)
  if (opts.allowNegative ? r === 0 : r <= 0) throw new ToolError(`"${key}" should be ${opts.allowNegative ? 'more or less than zero' : 'more than zero'}.`)
  if (Math.abs(r) >= 1e12) throw new ToolError(`"${key}" is too large.`)
  return r
}

export function day(a: Args, key: string, fallback: string | null = null): string | null {
  const v = a[key]
  if (v == null || v === '') return fallback
  if (!isDate(v)) throw new ToolError(`"${key}" should be a date like 2026-11-18.`)
  return v
}

export function oneOf<T extends string>(a: Args, key: string, values: readonly T[], fallback?: T): T {
  const v = a[key] ?? fallback
  if (typeof v !== 'string' || !values.includes(v as T)) throw new ToolError(`"${key}" must be one of: ${values.join(', ')}.`)
  return v as T
}

function flag(a: Args, key: string): boolean | null {
  const v = a[key]
  if (v == null) return null
  if (typeof v === 'boolean') return v
  // some clients send booleans as text
  if (v === 'true' || v === 'false') return v === 'true'
  throw new ToolError(`"${key}" should be true or false.`)
}

/** history_only: a past entry the balances already reflect. Only sent to the database when true, so rows keep the default. */
const HISTORY_ONLY = {
  type: 'boolean',
  description:
    'true for a past entry that the account balances already reflect (e.g. spent before they started tracking, or before they last set their balances): it still counts in the month\'s totals, budgets, tithe and loans, but leaves account balances alone. Default false.',
}
const historyRow = (a: Args) => (flag(a, 'history_only') ? { affects_balance: false } : {})

export function limit(a: Args, fallback: number, max: number): number {
  const v = a.limit
  if (v == null) return fallback
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) throw new ToolError('"limit" should be a whole number above zero.')
  return Math.min(v, max)
}

// ---------------------------------------------------------------- lookups by id or name

export const lower = (s: string) => s.trim().toLowerCase()

export function pickAccount(d: Data, ref: string, field = 'account'): Account {
  const r = lower(ref)
  const a = d.accounts.find((x) => x.id === ref) ?? d.accounts.find((x) => !x.archived && lower(x.name) === r) ?? d.accounts.find((x) => lower(x.name) === r)
  if (!a) throw new ToolError(`No account called "${ref}" (${field}). Accounts: ${d.accounts.filter((x) => !x.archived).map((x) => x.name).join(', ') || 'none yet'}.`)
  return a
}

export function pickCategory(d: Data, ref: string, kind?: CategoryKind): Category {
  const r = lower(ref)
  const pool = d.categories.filter((c) => !kind || c.kind === kind)
  const c = pool.find((x) => x.id === ref) ?? pool.find((x) => !x.archived && lower(x.name) === r) ?? pool.find((x) => lower(x.name) === r)
  if (!c) {
    const valid = pool.filter((x) => !x.archived).map((x) => (kind ? x.name : `${x.name} (${x.kind})`))
    throw new ToolError(`No ${kind ? `${kind} ` : ''}category called "${ref}". Categories: ${valid.join(', ') || 'none'}.`)
  }
  return c
}

export function pickById<T extends { id: string }>(rows: T[], id: string | null, what: string, label: (r: T) => string, hint: string): T {
  if (!id) throw new ToolError(`Say which ${what} (its id from ${hint}).`)
  const exact = rows.find((r) => r.id === id) ?? rows.filter((r) => lower(label(r)) === lower(id)).at(0)
  if (!exact) throw new ToolError(`No ${what} with id or name "${id}". Look it up with ${hint}.`)
  return exact
}

export function names(d: Data) {
  const account = new Map(d.accounts.map((a) => [a.id, a.name]))
  const category = new Map(d.categories.map((c) => [c.id, c.name]))
  const person = new Map(d.people.map((p) => [p.id, p.name]))
  const place = new Map((d.places ?? []).map((p) => [p.id, p.name]))
  const debt = new Map(d.debts.map((x) => [x.id, x]))
  const bill = new Map(d.recurring.map((r) => [r.id, r.title]))
  return { account, category, person, place, debt, bill }
}
type Names = ReturnType<typeof names>

export const KIND_LABEL: Record<Tx['kind'], string> = {
  expense: 'expense', income: 'income', giving: 'giving', transfer: 'transfer', debt_out: 'loan money out', debt_in: 'loan money in',
}

export function entryView(t: Tx, n: Names) {
  const loan = t.debt_id ? n.debt.get(t.debt_id) : undefined
  return {
    id: t.id,
    date: t.occurred_on,
    kind: t.kind,
    kind_label: KIND_LABEL[t.kind],
    amount: t.amount,
    account: n.account.get(t.account_id) ?? null,
    ...(t.to_account_id && { to_account: n.account.get(t.to_account_id) ?? null }),
    ...(t.category_id && { category: n.category.get(t.category_id) ?? null }),
    ...(loan && { loan: { id: loan.id, title: loan.title, person: n.person.get(loan.person_id) ?? null } }),
    ...(t.recurring_id && { bill: n.bill.get(t.recurring_id) ?? null }),
    // where and who (Activity → Insights ranks these), and the breakdown into items
    ...(t.place_id && { place: n.place.get(t.place_id) ?? null }),
    ...(t.person_id && { person: n.person.get(t.person_id) ?? null }),
    ...(t.with_people?.length && { with_people: t.with_people.map((id) => n.person.get(id) ?? null) }),
    ...(t.items?.length && {
      items: t.items.map((i) => ({ name: i.name, ...(i.amount != null && { amount: i.amount }), ...(i.qty && { qty: i.qty }), ...(i.category_id && { category: n.category.get(i.category_id) ?? null }) })),
    }),
    note: t.note,
    ...(t.details && { details: t.details }),
    ...(t.picture && { picture: t.picture }),
    ...(t.affects_balance === false && { history_only: true }),
    ...(isFix(t) && { balance_fix: 'from a month-end check: moves the balance, not counted as spending or income' }),
    ...(t.receipt_path && { has_receipt_photo: true }),
  }
}

/** Database column -> the argument name Claude knows, for update_entries results. */
const CHANGED_NAME: Record<string, string> = {
  occurred_on: 'date', account_id: 'account', to_account_id: 'to_account', category_id: 'category', place_id: 'place',
  person_id: 'person', with_people: 'with_people', recurring_id: 'bill', affects_balance: 'history_only',
}

/** An entry in a few fields, for long reviews (list_entries compact). A loan entry's person is the loan's. */
export function compactView(t: Tx, n: Names) {
  const loan = t.debt_id ? n.debt.get(t.debt_id) : undefined
  const person = t.person_id ?? loan?.person_id
  return {
    id: t.id,
    date: t.occurred_on,
    kind: t.kind,
    amount: t.amount,
    note: t.note,
    ...(t.category_id && { category: n.category.get(t.category_id) ?? null }),
    ...(t.place_id && { place: n.place.get(t.place_id) ?? null }),
    ...(person && { person: n.person.get(person) ?? null }),
    ...(t.with_people?.length && { with_people: t.with_people.map((id) => n.person.get(id) ?? null) }),
    ...(t.recurring_id && { bill: n.bill.get(t.recurring_id) ?? null }),
  }
}

export function loanView(x: Debt, d: Data, n: Names, today: string, withPayments = false) {
  const paid = debtPaid(x, d.transactions)
  const left = debtLeft(x, d.transactions)
  const back = x.direction === 'owed_to_me' ? 'debt_in' : 'debt_out'
  const iou = x.kind === 'split'
  const origin = iou && x.entry_id ? d.transactions.find((t) => t.id === x.entry_id) : undefined
  return {
    id: x.id,
    kind: iou ? 'IOU from a split' : 'loan',
    ...(origin && { entry: { id: origin.id, date: origin.occurred_on, title: origin.note || (origin.category_id ? n.category.get(origin.category_id) : null) || 'Split' } }),
    person: n.person.get(x.person_id) ?? null,
    direction: x.direction,
    direction_label: x.direction === 'owed_to_me' ? 'they owe me (I lent it)' : 'I owe them (I borrowed it)',
    title: x.title,
    principal: x.principal,
    paid,
    left,
    started_on: x.started_on,
    due_on: x.due_on,
    ...(x.due_on && !x.closed_at && { due: dueLabel(x.due_on, today) }),
    status: x.closed_at ? (paid >= x.principal - 0.005 ? 'paid' : 'closed (forgiven or settled)') : iou ? 'to_settle' : 'open',
    note: x.note,
    ...(withPayments && {
      payments: d.transactions
        .filter((t) => t.debt_id === x.id && t.kind === back)
        .sort((a, b) => b.occurred_on.localeCompare(a.occurred_on))
        .map((t) => ({ id: t.id, date: t.occurred_on, amount: t.amount, account: n.account.get(t.account_id) ?? null })),
    }),
  }
}

export function billView(r: Tables['recurring'], n: Names, today: string) {
  return {
    id: r.id,
    title: r.title,
    kind: r.kind,
    amount: r.amount,
    repeats: frequencyLabel(r),
    next_due: r.next_due,
    status: r.active ? dueLabel(r.next_due, today) : r.payments_left === 0 ? 'fully paid' : 'paused',
    account: r.account_id ? n.account.get(r.account_id) ?? null : null,
    ...(r.kind === 'transfer' && { card_payment: true, to_card: r.to_account_id ? n.account.get(r.to_account_id) ?? null : null }),
    ...(r.payments_left != null && { payments_left: r.payments_left }),
    category: r.category_id ? n.category.get(r.category_id) ?? null : null,
    note: r.note,
  }
}

export function noteView(x: Note, today: string) {
  return {
    id: x.id,
    body: x.body,
    person: x.person,
    amount: x.amount,
    remind_on: x.remind_on,
    ...(x.remind_on && !x.done_at && x.remind_on <= today && { reminder_due: true }),
    noted_on: x.created_at?.slice(0, 10) ?? null,
    done: Boolean(x.done_at),
  }
}

export function goalView(g: Tables['goals'], d: Data, today: string) {
  const saved = goalSaved(g, d.goal_entries)
  const left = Math.max(0, round2(g.target - saved))
  const months = g.target_on && g.target_on > today ? Math.max(1, Math.ceil(daysBetween(today, g.target_on) / 30.44)) : null
  return {
    id: g.id,
    name: g.name,
    target: g.target,
    saved,
    left,
    pct: Math.round((saved / g.target) * 100),
    target_on: g.target_on,
    ...(months && left > 0 && { per_month_to_reach_it: round2(left / months) }),
    status: g.closed_at ? 'closed' : saved >= g.target ? 'reached' : 'saving',
  }
}

export const accountsView = (d: Data) => {
  const bal = balances(d.accounts, d.transactions)
  return d.accounts
    .filter((a) => !a.archived)
    .sort((a, b) => a.sort - b.sort)
    .map((a) => {
      const balance = bal.get(a.id) ?? 0
      if (a.kind !== 'card') return { id: a.id, name: a.name, kind: a.kind, balance }
      const c = cardStatus(a, balance)
      return { id: a.id, name: a.name, kind: a.kind, balance, owed: c.owed, ...(c.limit != null && { credit_limit: c.limit, left_to_spend: c.left }) }
    })
}

// ---------------------------------------------------------------- places, people and items on entries

/** Entries that can name a place and a person and be broken down into items (as in the app's form). */
export const HAS_PARTIES: readonly Tx['kind'][] = ['expense', 'income', 'giving']

export const PLACE_ARG = S('Where it was spent or came from: a store or establishment, like "SM Supermarket" or "Jollibee". A known place by name or id; a new name is added to their places.', { maxLength: 80 })
export const PERSON_ARG = S('Who it was spent on, sent to, given to or received from. A known person by name or id; a new name is added to their people.', { maxLength: 60 })
export const WITH_PEOPLE_ARG = {
  type: 'array',
  items: { type: 'string', maxLength: 60 },
  maxItems: 10,
  description: 'Other people it was spent with or for, besides person (names or ids; a new name is added to their people). "Dinner with Mike and MJ": person "Mike", with_people ["MJ"]. Replaces the list; [] clears it.',
}

/** with_people from an argument: names or ids, checked. undefined = not given; null or [] = none. */
export function peopleArg(a: Args): string[] | null {
  const v = a.with_people
  if (v === undefined) return null
  if (v === null) return []
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) throw new ToolError('"with_people" should be a list of names, like ["MJ"].')
  if (v.length > 10) throw new ToolError('At most 10 other people.')
  return (v as string[]).map((x) => x.trim()).filter(Boolean).map((x) => {
    if (x.length > 60) throw new ToolError(`"${x.slice(0, 20)}…" is too long for a name (60 characters at most).`)
    return x
  })
}

export const ITEMS_ARG = {
  type: 'array',
  maxItems: 40,
  description: 'The total broken down into items, like [{"name": "Graham nests", "qty": 13, "amount": 390}]. An item can be without a price ("Utensils"), which only says what was bought. Priced items add up to at most the amount; the rest counts under the entry\'s category. An item\'s category (same kind as the entry) is only needed when it differs from the entry\'s.',
  items: obj({ name: S('What it was.', { maxLength: 80 }), amount: N('Pesos, more than zero. Leave it out when there\'s no price.'), qty: N('How many, a whole number (optional).'), category: S('Optional: a category of the same kind, when different from the entry\'s.') }, ['name']),
}

/**
 * The place or person named in an argument: an existing one (by id, or by name with case and spaces ignored), or one
 * added now. Returns null for no name. `made` remembers what this call added, so one name is added only once.
 */
export async function partyFor(d: Data, db: Db, kind: 'place' | 'person', ref: string | null, made: Map<string, string>): Promise<{ id: string; name: string; added: boolean } | null> {
  if (!ref) return null
  const rows = (kind === 'place' ? d.places : d.people) ?? []
  const hit = rows.find((r) => r.id === ref) ?? rows.find((r) => lower(r.name) === lower(ref))
  if (hit) return { id: hit.id, name: hit.name, added: false }
  const name = ref.trim().slice(0, kind === 'place' ? 80 : 60)
  const key = `${kind}:${lower(name)}`
  const before = made.get(key)
  if (before) return { id: before, name, added: false }
  const saved = await db.insert(kind === 'place' ? 'places' : 'people', { name, note: null })
  made.set(key, saved.id)
  rows.push(saved as never)
  return { id: saved.id, name: saved.name, added: true }
}

/** Items from an argument, checked: names, positive amounts, categories of the entry's kind. null = not given. */
export function itemsArg(a: Args, d: Data, kind: Tx['kind']): TxItem[] | null {
  const v = a.items
  if (v === undefined) return null
  if (v === null) return []
  if (!Array.isArray(v)) throw new ToolError('"items" should be a list like [{"name": "Rice", "amount": 250}].')
  if (v.length > 40) throw new ToolError('At most 40 items.')
  return v.map((raw, i) => {
    if (!raw || typeof raw !== 'object') throw new ToolError(`Item ${i + 1} should be {"name", "amount"}.`)
    const it = raw as Args
    const name = text(it, 'name', { required: true, max: 80 })!
    const amount = money(it, 'amount')
    const q = it.qty
    if (q != null && (typeof q !== 'number' || !Number.isInteger(q) || q < 1 || q > 999)) throw new ToolError(`Item ${i + 1}: "qty" should be a whole number from 1 to 999.`)
    const ref = text(it, 'category')
    const category_id = ref ? pickCategory(d, ref, kind as CategoryKind).id : null
    return { name, amount, ...(q != null && { qty: q as number }), category_id }
  })
}

/** A fee with an entry is its own expense: same account and day, a fees category (else Bills, else Other). As the app's lib/fees.ts. */
export function feeRow(d: Data, main: Pick<Tx, 'kind' | 'account_id' | 'occurred_on' | 'note' | 'affects_balance'>, amount: number, categoryName?: string): Partial<Tx> {
  const live = d.categories.filter((c) => c.kind === 'expense' && !c.archived)
  const cat = live.find((c) => /\b(fees?|charges?)\b/i.test(c.name)) ?? live.find((c) => c.name === 'Bills') ?? live.find((c) => c.name === 'Other')
  const what = main.note?.trim() || (main.kind === 'transfer' ? 'Transfer' : categoryName || 'Payment')
  return {
    kind: 'expense', amount, occurred_on: main.occurred_on, account_id: main.account_id, to_account_id: null, category_id: cat?.id ?? null,
    debt_id: null, recurring_id: null, note: /\bfee$/i.test(what) ? what : `${what} fee`, ...(main.affects_balance === false && { affects_balance: false }),
  }
}

export const PICTURE_ARG = S('The entry\'s picture in the app\'s lists: "icon:<name>" (a Manna icon, e.g. icon:icedcoffee, icon:food), "brand:<key>" (a store logo, e.g. brand:jollibee), or "gallery:<id>" (one of their own photos, from list_gallery). An empty string clears it, so the store\'s picture or the icon shows again.')

/** A picture from an argument, checked against the shapes the database takes; a gallery photo must be theirs. undefined = not given. */
export function pictureArg(a: Args, d: Data): string | null | undefined {
  if (a.picture === undefined) return undefined
  const v = text(a, 'picture', { max: 60 })
  if (!v) return null
  if (/^(icon|brand):[a-z0-9-]{1,40}$/.test(v)) return v
  const m = v.match(/^gallery:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/)
  if (m && (d.gallery ?? []).some((g) => g.id === m[1])) return v
  if (m) throw new ToolError('No photo with that id in their gallery. See list_gallery.')
  throw new ToolError('"picture" should look like icon:icedcoffee, brand:jollibee or gallery:<id from list_gallery>.')
}

/** The people named, looked up or added, as ids: each once, never the entry's first person. */
async function withPeopleIds(d: Data, db: Db, refs: string[], first: string | null | undefined, made: Map<string, string>, added: string[]): Promise<string[]> {
  const ids: string[] = []
  for (const ref of refs) {
    const p = await partyFor(d, db, 'person', ref, made)
    if (!p) continue
    if (p.added) added.push(`person "${p.name}"`)
    if (p.id !== first && !ids.includes(p.id)) ids.push(p.id)
  }
  return ids
}

/**
 * An entry's people after a change, kept tidy: the first person is never also in with_people, and if the first
 * person is gone the next one moves up. Writes person_id / with_people into the patch only when they differ from
 * what's stored, or were already in the patch.
 */
function settlePeople(t: Partial<Tx> | undefined, patch: Partial<Tx>): void {
  const storedFirst = t?.person_id ?? null
  const storedOthers = t?.with_people ?? []
  let first = 'person_id' in patch ? patch.person_id ?? null : storedFirst
  let others = [...new Set('with_people' in patch ? patch.with_people ?? [] : storedOthers)].filter((id) => id !== first)
  if (!first && others.length) [first, ...others] = others
  if (first !== storedFirst || 'person_id' in patch) patch.person_id = first
  const same = storedOthers.length === others.length && storedOthers.every((id, i) => id === others[i])
  if (!same || 'with_people' in patch) patch.with_people = others
}

export function itemsFit(items: TxItem[], amount: number) {
  const sum = round2(items.reduce((s, i) => s + (i.amount ?? 0), 0))
  if (sum > amount + 0.004) throw new ToolError(`The items add up to ${sum}, more than the entry's ${amount}. Fix an item or the amount.`)
}

// ---------------------------------------------------------------- read tools

const overview: Tool = {
  name: 'overview',
  title: 'Overview of my money',
  description:
    'Start here. Today\'s date (Philippine time), every account with its balance, this month\'s income, spending, giving and budget left (with a daily allowance), the tithe, bills due within a week or late, money owed either way, savings goals, and KATY\'s notes that are due.',
  inputSchema: obj({}),
  readOnly: true,
  async run(_a, { db, today }) {
    const d = await db.load()
    const n = names(d)
    const month = monthOf(today)
    const totals = monthTotals(d.transactions, month)
    const accounts = accountsView(d)
    const open = d.debts.filter((x) => !x.closed_at)
    const sum = (xs: Debt[]) => round2(xs.reduce((s, x) => s + debtLeft(x, d.transactions), 0))
    const owedToMe = open.filter((x) => x.direction === 'owed_to_me')
    const iOwe = open.filter((x) => x.direction === 'i_owe')
    const bills = d.recurring
      .filter((r) => r.active && r.next_due <= addDays(today, 7))
      .sort((a, b) => a.next_due.localeCompare(b.next_due))
    const notes = d.notes.filter((x) => !x.done_at)
    return {
      today,
      month,
      currency: d.settings.currency,
      total_balance: round2(accounts.reduce((s, a) => s + a.balance, 0)),
      ...(() => {
        const p = moneyPicture(d.accounts.filter((x) => !x.archived), balances(d.accounts, d.transactions))
        return p.owed > 0 ? { money: { in_accounts: p.have, owed_on_cards: p.owed, free_to_use: p.free } } : {}
      })(),
      accounts,
      this_month: {
        income: totals.income,
        spent: totals.spent,
        given: totals.given,
        plan: monthPlan(d.budgets, totals, today, month),
      },
      tithe: tithe(d.transactions, d.categories, month, d.settings),
      bills_due_within_7_days_or_late: bills.map((r) => billView(r, n, today)),
      loans: {
        owed_to_me: { total_left: sum(owedToMe), count: owedToMe.length },
        i_owe: { total_left: sum(iOwe), count: iOwe.length },
        overdue: open.filter((x) => x.due_on && x.due_on < today).map((x) => loanView(x, d, n, today)),
      },
      goals: d.goals.filter((g) => !g.closed_at).map((g) => goalView(g, d, today)),
      notes: {
        open: notes.length,
        reminders_due: notes.filter((x) => x.remind_on && x.remind_on <= today).map((x) => noteView(x, today)),
      },
    }
  },
}

const getSetup: Tool = {
  name: 'get_setup',
  title: 'Accounts, categories and people',
  description:
    'The names to use when recording: accounts (with balances), spending/income/giving categories, the people (on entries and loans) and places (stores) they use, the tithe (a percentage, or tithe_fixed_amount when it is a set amount each month) and the currency. Hidden accounts and categories are listed separately; they keep their history but are not offered for new entries.',
  inputSchema: obj({}),
  readOnly: true,
  async run(_a, { db, today }) {
    const d = await db.load()
    const bal = balances(d.accounts, d.transactions)
    const cats = (k: CategoryKind) => d.categories.filter((c) => c.kind === k && !c.archived).sort((a, b) => a.sort - b.sort).map((c) => ({ id: c.id, name: c.name }))
    const budget = new Map(d.budgets.map((b) => [b.category_id, b.amount]))
    return {
      today,
      currency: d.settings.currency,
      tithe_percent: d.settings.tithe_percent,
      ...(d.settings.tithe_amount != null && { tithe_fixed_amount: d.settings.tithe_amount, tithe_note: 'a set amount each month; tithe_percent is not used' }),
      accounts: accountsView(d),
      categories: {
        expense: cats('expense').map((c) => ({ ...c, monthly_budget: budget.get(c.id) ?? null })),
        income: cats('income'),
        giving: cats('giving'),
      },
      people: d.people.map((p) => ({ id: p.id, name: p.name })),
      places: (d.places ?? []).map((p) => ({ id: p.id, name: p.name })),
      hidden: {
        accounts: d.accounts.filter((a) => a.archived).map((a) => ({ id: a.id, name: a.name, balance: bal.get(a.id) ?? 0 })),
        categories: d.categories.filter((c) => c.archived).map((c) => ({ id: c.id, name: c.name, kind: c.kind })),
      },
    }
  },
}

const listEntries: Tool = {
  name: 'list_entries',
  title: 'Find entries',
  description:
    'Entries (every movement of money), newest day first and, within a day, in the order the app shows them (arrange_day changes it), with totals for everything that matched. Each shows its place, person and items when it has them. With no dates it covers the current month. Filter by kind, account, category, place, person (on the entry or its loan), item, words, or "untagged" to find entries with no place or person yet (to tag them with tag_entries). Capped by "limit"; if "truncated" comes back true, narrow the filters before treating the list as complete (the totals always cover every match). With compact: true each entry is one short line, for reviews of many.',
  inputSchema: obj({
    from: DATE('First day to include.'),
    to: DATE('Last day to include.'),
    kind: S('Only this kind.', { enum: ['expense', 'income', 'giving', 'transfer', 'loan'] }),
    account: S('Account name or id (matches money leaving or arriving).'),
    category: S('Category name or id.'),
    place: S('Place name or id (part of a name works).'),
    person: S('Person on the entry (spent on, sent to, received from, or anyone else it was with) or in its loan; name or id, part of a name works.'),
    item: S('Words in a broken-down item\'s name, like "graham".'),
    untagged: S('Only spending, income and giving with no place (or no person) yet.', { enum: ['place', 'person'] }),
    search: S('Words to look for in the note, details, category, account, place, person, items or bill.'),
    limit: N('How many to return (default 50, at most 200; 500 with compact).'),
    compact: { type: 'boolean', description: 'true for a short line per entry (id, date, kind, amount, note, category, place, person, bill) and up to 500 at a time: for long reviews.' },
  }),
  readOnly: true,
  async run(a, { db, today }) {
    const d = await db.load()
    const n = names(d)
    const month = monthOf(today)
    let from = day(a, 'from')
    let to = day(a, 'to')
    if (!from && !to) {
      from = `${month}-01`
      to = endOfMonth(month)
    }
    from ??= '0000-01-01'
    to ??= '9999-12-31'
    if (from > to) throw new ToolError('"from" is after "to".')
    const kind = a.kind == null ? null : oneOf(a, 'kind', ['expense', 'income', 'giving', 'transfer', 'loan'] as const)
    const account = text(a, 'account') ? pickAccount(d, text(a, 'account')!) : null
    const category = text(a, 'category') ? pickCategory(d, text(a, 'category')!) : null
    const person = text(a, 'person')
    const place = text(a, 'place')
    const item = text(a, 'item')?.toLowerCase() ?? null
    const untagged = a.untagged == null ? null : oneOf(a, 'untagged', ['place', 'person'] as const)
    const words = text(a, 'search')?.toLowerCase() ?? null
    const compact = flag(a, 'compact') === true
    const max = limit(a, 50, compact ? 500 : 200)
    const like = (id: string | null | undefined, map: Map<string, string>, ref: string) => !!id && (id === ref || lower(map.get(id) ?? '').includes(lower(ref)))

    const matched = d.transactions
      .filter((t) => t.occurred_on >= from! && t.occurred_on <= to!)
      .filter((t) => !kind || (kind === 'loan' ? t.kind === 'debt_in' || t.kind === 'debt_out' : t.kind === kind))
      .filter((t) => !account || t.account_id === account.id || t.to_account_id === account.id)
      .filter((t) => !category || t.category_id === category.id)
      .filter((t) => {
        if (!person) return true
        const loan = t.debt_id ? n.debt.get(t.debt_id) : undefined
        return like(t.person_id, n.person, person) || (t.with_people ?? []).some((id) => like(id, n.person, person)) || like(loan?.person_id, n.person, person)
      })
      .filter((t) => !place || like(t.place_id, n.place, place))
      .filter((t) => !item || (t.items ?? []).some((i) => i.name.toLowerCase().includes(item)))
      .filter((t) => !untagged || (HAS_PARTIES.includes(t.kind) && !(untagged === 'place' ? t.place_id : t.person_id)))
      .filter((t) => {
        if (!words) return true
        const loan = t.debt_id ? n.debt.get(t.debt_id) : undefined
        const hay = [t.note, t.details, t.category_id && n.category.get(t.category_id), n.account.get(t.account_id), t.to_account_id && n.account.get(t.to_account_id),
          loan?.title, loan && n.person.get(loan.person_id), t.recurring_id && n.bill.get(t.recurring_id),
          t.place_id && n.place.get(t.place_id), t.person_id && n.person.get(t.person_id), ...(t.with_people ?? []).map((id) => n.person.get(id)), ...(t.items ?? []).map((i) => i.name)].filter(Boolean).join(' ').toLowerCase()
        return hay.includes(words)
      })
      .sort((x, y) => y.occurred_on.localeCompare(x.occurred_on) || withinDay(x, y))

    // balance fixes are listed, but they aren't spending or income
    const total = (k: Tx['kind']) => round2(matched.filter((t) => t.kind === k && !isFix(t)).reduce((s, t) => s + t.amount, 0))
    return {
      from: from === '0000-01-01' ? null : from,
      to: to === '9999-12-31' ? null : to,
      matched: matched.length,
      ...(matched.some((t) => t.affects_balance === false) && { history_only_entries: matched.filter((t) => t.affects_balance === false).length }),
      ...(matched.some(isFix) && { balance_fixes: matched.filter(isFix).length }),
      truncated: matched.length > max,
      totals: { income: total('income'), spent: total('expense'), given: total('giving'), transferred: total('transfer'), loan_money_out: total('debt_out'), loan_money_in: total('debt_in') },
      entries: matched.slice(0, max).map((t) => (compact ? compactView(t, n) : entryView(t, n))),
    }
  },
}

const spendingReport: Tool = {
  name: 'spending_report',
  title: 'Month report',
  description:
    'One month by category: what was spent against each budget (and categories without a budget), income, giving, the tithe, and the same totals for the month before. Defaults to the current month.',
  inputSchema: obj({ month: S('The month, YYYY-MM.', { pattern: '^\\d{4}-\\d{2}$' }) }),
  readOnly: true,
  async run(a, { db, today }) {
    const d = await db.load()
    const month = text(a, 'month') ?? monthOf(today)
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new ToolError('"month" should look like 2026-11.')
    const totals = monthTotals(d.transactions, month)
    const prev = monthTotals(d.transactions, shiftMonth(month, -1))
    const budget = new Map(d.budgets.map((b) => [b.category_id, b.amount]))
    const rows = d.categories
      .filter((c) => c.kind !== 'income' && (budget.has(c.id) || totals.byCategory.has(c.id)))
      .sort((x, y) => (x.kind === y.kind ? x.sort - y.sort : x.kind === 'expense' ? -1 : 1))
      .map((c) => {
        const spent = round2(totals.byCategory.get(c.id) ?? 0)
        const b = budget.get(c.id) ?? null
        return {
          category: c.name,
          kind: c.kind,
          spent,
          last_month: round2(prev.byCategory.get(c.id) ?? 0),
          budget: b,
          ...(b != null && { left: round2(b - spent), pct_used: Math.round((spent / b) * 100), over_budget: spent > b }),
        }
      })
    const uncategorised = round2(d.transactions.filter((t) => monthOf(t.occurred_on) === month && t.kind === 'expense' && !t.category_id && !isFix(t)).reduce((s, t) => s + t.amount, 0))
    return {
      month,
      income: totals.income,
      spent: totals.spent,
      given: totals.given,
      last_month: { income: prev.income, spent: prev.spent, given: prev.given },
      plan: monthPlan(d.budgets, totals, today, month),
      tithe: tithe(d.transactions, d.categories, month, d.settings),
      by_category: rows,
      ...(uncategorised > 0 && { spent_without_category: uncategorised }),
      income_by_category: d.categories
        .filter((c) => c.kind === 'income' && totals.byCategory.has(c.id))
        .map((c) => ({ category: c.name, amount: round2(totals.byCategory.get(c.id)!) })),
    }
  },
}

const listBills: Tool = {
  name: 'list_bills',
  title: 'Bills and regular income',
  description:
    'Recurring bills, subscriptions and regular income, soonest first, with how many days until each is due or how late it is. By default: active ones due within 30 days (late ones included). Use the id with pay_bill.',
  inputSchema: obj({
    within_days: N('Look this many days ahead (default 30).'),
    all: { type: 'boolean', description: 'Every bill, whatever its date, paused ones included.' },
  }),
  readOnly: true,
  async run(a, { db, today }) {
    const d = await db.load()
    const n = names(d)
    const days = typeof a.within_days === 'number' && a.within_days >= 0 ? Math.min(a.within_days, 366) : 30
    const until = addDays(today, days)
    const rows = d.recurring
      .filter((r) => a.all === true || (r.active && r.next_due <= until))
      .sort((x, y) => Number(y.active) - Number(x.active) || x.next_due.localeCompare(y.next_due))
    return { today, bills: rows.map((r) => billView(r, n, today)), total_due: round2(rows.filter((r) => r.active && r.kind !== 'income' && r.next_due <= until).reduce((s, r) => s + r.amount, 0)) }
  },
}

const listLoans: Tool = {
  name: 'list_loans',
  title: 'Loans and who owes whom',
  description:
    'Money lent and borrowed: who, which way, the amount, what has been paid back, what is left and when it is due, with each payment. Also the short IOUs that come from shared expenses (kind "IOU from a split", with the expense it came from). Status "open" (the default) lists open loans only; "to_settle" lists open IOUs from splits; "closed" lists settled or let-go ones of both kinds; "all" lists everything. Use the id with record_loan_payment, or with resolve_iou for an IOU.',
  inputSchema: obj({
    status: S('Which ones (default open: loans only; to_settle: IOUs from splits).', { enum: ['open', 'to_settle', 'closed', 'all'] }),
    person: S('Only loans or IOUs with this person.'),
  }),
  readOnly: true,
  async run(a, { db, today }) {
    const d = await db.load()
    const n = names(d)
    const status = oneOf(a, 'status', ['open', 'to_settle', 'closed', 'all'] as const, 'open')
    const person = text(a, 'person')
    const rows = d.debts
      .filter((x) => status === 'all' || (status === 'closed' ? Boolean(x.closed_at) : !x.closed_at && (x.kind === 'split') === (status === 'to_settle')))
      .filter((x) => !person || lower(n.person.get(x.person_id) ?? '').includes(lower(person)))
      .sort((x, y) => (x.due_on ?? '9999').localeCompare(y.due_on ?? '9999') || y.started_on.localeCompare(x.started_on))
    const left = (dir: Debt['direction']) => round2(rows.filter((x) => x.direction === dir).reduce((s, x) => s + debtLeft(x, d.transactions), 0))
    return {
      owed_to_me_left: left('owed_to_me'),
      i_owe_left: left('i_owe'),
      loans: rows.map((x) => loanView(x, d, n, today, true)),
    }
  },
}

const listGoals: Tool = {
  name: 'list_goals',
  title: 'Savings goals',
  description: 'Savings goals with what has been set aside, what is left, and how much a month would reach the target date. Use the id with add_to_goal.',
  inputSchema: obj({ include_closed: { type: 'boolean', description: 'Include closed goals.' } }),
  readOnly: true,
  async run(a, { db, today }) {
    const d = await db.load()
    return {
      goals: d.goals
        .filter((g) => a.include_closed === true || !g.closed_at)
        .map((g) => ({
          ...goalView(g, d, today),
          recent: d.goal_entries
            .filter((e) => e.goal_id === g.id)
            .sort((x, y) => y.occurred_on.localeCompare(x.occurred_on))
            .slice(0, 5)
            .map((e) => ({ date: e.occurred_on, amount: e.amount, note: e.note })),
        })),
    }
  },
}

const listNotes: Tool = {
  name: 'list_notes',
  title: 'KATY\'s notes',
  description:
    'Things the person asked KATY (the app\'s companion) to remember without moving money: a request for help, a promise, something to decide later. Open notes by default; "reminder_due" marks ones whose day has come.',
  inputSchema: obj({
    status: S('Which notes (default open).', { enum: ['open', 'done', 'all'] }),
    search: S('Words or a person to look for.'),
  }),
  readOnly: true,
  async run(a, { db, today }) {
    const d = await db.load()
    const status = oneOf(a, 'status', ['open', 'done', 'all'] as const, 'open')
    const words = text(a, 'search')?.toLowerCase()
    return {
      notes: d.notes
        .filter((x) => status === 'all' || (status === 'open' ? !x.done_at : Boolean(x.done_at)))
        .filter((x) => !words || `${x.body} ${x.person ?? ''}`.toLowerCase().includes(words))
        .sort((x, y) => (y.created_at ?? '').localeCompare(x.created_at ?? ''))
        .map((x) => noteView(x, today)),
    }
  },
}

// ---------------------------------------------------------------- write tools

const SPLIT_ARG = {
  type: 'object',
  description:
    'Splits an expense (kind expense only) with other people; "amount" is the whole total. Paid by me (paid_by "me", the default): name who it was split with, either as person and with_people (shared equally; any leftover centavos go to me) or as shares. The person\'s own share is recorded as spending, and each other person gets an IOU "to settle" for their share. Paid by someone else (paid_by is their name): "amount" is the total, my_share is what I owe them (default the whole total), the expense is recorded as history only (no balance changes) and one IOU I owe them is added; "account" is then optional. Not for use with items, fee, history_only, or with person and with_people when paid_by is someone else.',
  properties: {
    paid_by: S('"me" (default) or the name of the person who paid.', { maxLength: 60 }),
    shares: {
      type: 'array',
      maxItems: 10,
      description: 'Paid by me only: what each other person owes, like [{"person": "Mike", "amount": 500}]. With shares, leave out person and with_people. Together with my_share they must add up to the total.',
      items: obj({ person: S('Their name or id.', { maxLength: 60 }), amount: N('Pesos they owe, more than zero.') }, ['person', 'amount']),
    },
    my_share: N('My own share in pesos. With shares: default is what is left of the total after the shares (0 is allowed when I paid). Paid by someone else: default is the whole total, and it must be more than 0.', { minimum: 0 }),
  },
  additionalProperties: false,
}

/** Reads one share's pesos without refusing zero (the rules refuse it with a clearer reason): NaN when it isn't an amount. */
function shareAmount(v: unknown): number {
  const n = typeof v === 'string' ? Number(v.replace(/[,\s₱]/g, '')) : v
  return typeof n === 'number' && Number.isFinite(n) ? n : Number.NaN
}

/** add_entry with "split": the money rules in split.ts, with the arguments checked here. */
async function addSplit(a: Args, d: Data, db: Db, today: string, total: number) {
  const raw = a.split
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ToolError('"split" should be an object like {"paid_by": "me", "shares": [{"person": "Mike", "amount": 500}]}.')
  const sp = raw as Args
  if (oneOf(a, 'kind', ['expense', 'income', 'giving', 'transfer'] as const) !== 'expense') throw new ToolError('Only an expense can be split.')
  for (const k of ['items', 'fee', 'history_only'] as const) if (a[k] != null && a[k] !== false) throw new ToolError(`"${k}" can't be used together with "split".`)
  const paidByRef = text(sp, 'paid_by', { max: 60 })
  const byMe = !paidByRef || lower(paidByRef) === 'me'
  const personRef = text(a, 'person', { max: 60 })
  const others = peopleArg(a) ?? []
  const myShareGiven = sp.my_share != null && sp.my_share !== ''
  let myShare = myShareGiven ? shareAmount(sp.my_share) : total
  const accountRef = text(a, 'account')
  if (!accountRef && byMe) throw new ToolError('"account" is required.')
  const account = accountRef ? pickAccount(d, accountRef) : d.accounts.find((x) => !x.archived) ?? d.accounts[0]
  if (!account) throw new ToolError('Add an account first.')
  const occurred_on = day(a, 'date', today)!
  const note = text(a, 'note', { max: 200 })
  const details = text(a, 'details', { max: 2000 })
  const picture = pictureArg(a, d)
  const ref = text(a, 'category')
  const cat = ref ? pickCategory(d, ref, 'expense') : d.categories.find((c) => c.kind === 'expense' && !c.archived && lower(c.name) === 'other') ?? null
  const base: Partial<Tx> & { amount: number; account_id: string; occurred_on: string } = {
    amount: total, occurred_on, account_id: account.id, note, ...(details && { details }), ...(picture && { picture }),
    to_account_id: null, category_id: cat?.id ?? null, debt_id: null, recurring_id: null,
  }
  const made = new Map<string, string>()
  const placeRef = text(a, 'place', { max: 80 })
  const addedNames: string[] = []
  const resolvePerson = async (r: string) => {
    const p = (await partyFor(d, db, 'person', r, made))!
    if (p.added) addedNames.push(`person "${p.name}"`)
    return { id: p.id, created: p.added }
  }
  let shares: { person: string; amount: number }[] = []
  if (!byMe) {
    if (personRef || others.length || sp.shares != null) throw new ToolError('When someone else paid, name them in paid_by only; leave out person, with_people and shares.')
  } else if (sp.shares != null) {
    if (!Array.isArray(sp.shares)) throw new ToolError('"shares" should be a list like [{"person": "Mike", "amount": 500}].')
    if (personRef || others.length) throw new ToolError('With shares, name the people in shares and leave out person and with_people.')
    shares = (sp.shares as unknown[]).map((s, i) => {
      if (!s || typeof s !== 'object') throw new ToolError(`Share ${i + 1} should be {"person", "amount"}.`)
      return { person: text(s as Args, 'person', { required: true, max: 60 })!, amount: shareAmount((s as Args).amount) }
    })
    const seen = new Set<string>()
    for (const s of shares) {
      if (seen.has(lower(s.person))) throw new ToolError(`${s.person} is listed twice. List each person once.`)
      seen.add(lower(s.person))
    }
    if (!myShareGiven) {
      const left = total - shares.reduce((sum, s) => sum + (Number.isFinite(s.amount) ? s.amount : 0), 0)
      myShare = Number.isFinite(left) && left > 0 ? round2(left) : 0
    }
  } else {
    const order = [personRef, ...others].filter((x): x is string => Boolean(x))
    const refs = order.filter((x, i) => order.findIndex((y) => lower(y) === lower(x)) === i)
    if (!refs.length) throw new ToolError('Name the people it was split with (person and with_people, or shares).')
    const [mine, ...theirs] = equalShares(total, refs.length)
    shares = refs.map((person, i) => ({ person, amount: theirs[i] }))
    if (!myShareGiven) myShare = mine
  }
  // check the split before anything is created, so a refused one leaves no new place behind
  const problem = splitProblem(total, { paidBy: byMe ? 'me' : paidByRef!, myShare: round2(myShare), shares: shares.map((x) => ({ ...x, amount: round2(x.amount) })) })
  if (problem) throw new ToolError(problem)
  const place = await partyFor(d, db, 'place', placeRef, made)
  if (place) {
    base.place_id = place.id
    if (place.added) addedNames.unshift(`place "${place.name}"`)
  }
  const result = await saveSplit(db, d, base, { paidBy: byMe ? 'me' : paidByRef!, shares, myShare }, resolvePerson)
  const n = names(d)
  const balance = balances(d.accounts, d.transactions)
  return {
    ...(result.expense && { recorded: entryView(result.expense, n) }),
    ious: result.debts.map((x) => loanView(x, d, n, today)),
    ...(addedNames.length && { added: addedNames }),
    ...(byMe ? { balance_after: { [account.name]: balance.get(account.id) } } : { history_only: 'counted in spending; balances unchanged', balance_now: { [account.name]: balance.get(account.id) } }),
  }
}

const addEntry: Tool = {
  name: 'add_entry',
  title: 'Record an entry',
  description:
    'To split an expense with others, give "split" (see its description): it records the person\'s own share as spending and an IOU for each person who owes them, or the whole expense and an IOU they owe when someone else paid. Record money spent (expense), received (income), given to church or others (giving: tithes, offerings, missions, help), or moved between the person\'s own accounts (transfer). For loans use record_loan, for a bill use pay_bill. Account and category take a name or an id (see get_setup). Spending, income and giving can also name the place (store) and person (and anyone else it was with, in with_people), and break the total into items: these feed Activity → Insights. A fee charged with it (a Wise transfer fee, a service fee) goes in "fee" and is saved as its own expense from the same account. For past entries the balances already include, set history_only. Returns exactly what was saved.',
  inputSchema: obj({
    kind: S('What happened.', { enum: ['expense', 'income', 'giving', 'transfer'] }),
    amount: N('Pesos, more than zero.'),
    account: S('Account the money left (or arrived in, for income).'),
    to_account: S('Transfers only: the account it went to.'),
    category: S('A category of the same kind. Left out: "Other" when that kind has one.'),
    date: DATE('When it happened (default today).'),
    note: S('Short label, like "Lunch at Jollibee". It is the entry\'s title in the app.', { maxLength: 200 }),
    details: S('Optional longer context to keep with it (who it was split with, why, what to remember), only when they gave some.', { maxLength: 2000 }),
    place: PLACE_ARG,
    person: PERSON_ARG,
    with_people: WITH_PEOPLE_ARG,
    items: ITEMS_ARG,
    fee: N('A fee charged with it, in pesos (e.g. the Wise or InstaPay fee on a transfer): saved as a separate expense from the same account on the same day.'),
    picture: PICTURE_ARG,
    history_only: HISTORY_ONLY,
    split: SPLIT_ARG,
  }, ['kind', 'amount']),
  readOnly: false,
  async run(a, { db, today }) {
    const d = await db.load()
    const kind = oneOf(a, 'kind', ['expense', 'income', 'giving', 'transfer'] as const)
    const amount = money(a, 'amount', { required: true })!
    if (a.split != null) return addSplit(a, d, db, today, amount)
    const account = pickAccount(d, text(a, 'account', { required: true })!)
    const occurred_on = day(a, 'date', today)!
    const note = text(a, 'note', { max: 200 })
    const details = text(a, 'details', { max: 2000 })
    const picture = pictureArg(a, d)
    const row: Partial<Tx> = { kind, amount, occurred_on, account_id: account.id, note, ...(details && { details }), ...(picture && { picture }), to_account_id: null, category_id: null, debt_id: null, recurring_id: null, ...historyRow(a) }
    let to: Account | null = null
    let cat: Category | null = null
    if (kind === 'transfer') {
      to = pickAccount(d, text(a, 'to_account', { required: true })!, 'to_account')
      if (to.id === account.id) throw new ToolError('A transfer needs two different accounts.')
      row.to_account_id = to.id
    } else {
      const ref = text(a, 'category')
      cat = ref ? pickCategory(d, ref, kind) : d.categories.find((c) => c.kind === kind && !c.archived && lower(c.name) === 'other') ?? null
      row.category_id = cat?.id ?? null
    }
    const placeRef = text(a, 'place', { max: 80 })
    const personRef = text(a, 'person', { max: 60 })
    const items = itemsArg(a, d, kind)
    const others = peopleArg(a)
    if (kind === 'transfer' && (placeRef || personRef || items?.length || others?.length)) throw new ToolError('A transfer between their own accounts has no place, person or items.')
    if (items?.length) (itemsFit(items, amount), (row.items = items))
    const made = new Map<string, string>()
    const place = await partyFor(d, db, 'place', placeRef, made)
    const person = await partyFor(d, db, 'person', personRef, made)
    if (place) row.place_id = place.id
    if (person) row.person_id = person.id
    const addedNames = [place?.added && `place "${place.name}"`, person?.added && `person "${person.name}"`].filter(Boolean) as string[]
    if (others?.length) {
      const ids = await withPeopleIds(d, db, others, person?.id ?? null, made, addedNames)
      if (!row.person_id && ids.length) row.person_id = ids.shift()
      if (ids.length) row.with_people = ids
    }
    const feeAmount = money(a, 'fee')
    const saved = await db.insert('transactions', row)
    const fee = feeAmount ? await db.insert('transactions', feeRow(d, saved, feeAmount, cat?.name)) : null
    const after = balances(d.accounts, [...d.transactions, saved, ...(fee ? [fee] : [])])
    const balance = { [account.name]: after.get(account.id), ...(to && { [to.name]: after.get(to.id) }) }
    return {
      recorded: entryView(saved, names(d)),
      ...(fee && { fee: entryView(fee, names(d)) }),
      ...(addedNames.length && { added: addedNames }),
      ...(saved.affects_balance === false ? { history_only: 'counted in totals; balances unchanged', balance_now: balance } : { balance_after: balance }),
    }
  },
}

/** An entry can be a bill's payment only when it moves money the way the bill does. */
function billFits(bill: Tables['recurring'], t: Tx) {
  if (bill.kind === 'transfer') {
    if (t.kind !== 'transfer' || t.to_account_id !== bill.to_account_id) throw new ToolError(`"${bill.title}" is a card payment: only a transfer to that card can be its payment.`)
    return
  }
  if (t.kind !== bill.kind) throw new ToolError(`"${bill.title}" is ${bill.kind === 'expense' ? 'a bill (expense)' : `regular ${bill.kind}`}; this entry is ${KIND_LABEL[t.kind]}.`)
}

/** The fields of one entry change: update_entry's arguments, and each item of update_entries. */
const ENTRY_FIELDS = {
  amount: N('New amount in pesos.'),
  date: DATE('New date.'),
  account: S('New account (name or id).'),
  to_account: S('Transfers only: new destination account.'),
  category: S('New category of the same kind (name or id).'),
  note: S('New note (the entry\'s title); an empty string clears it.', { maxLength: 200 }),
  details: S('New details (longer context kept with it); an empty string clears them.', { maxLength: 2000 }),
  picture: PICTURE_ARG,
  place: { ...PLACE_ARG, description: `${PLACE_ARG.description} An empty string clears it.` },
  person: { ...PERSON_ARG, description: `${PERSON_ARG.description} An empty string clears it.` },
  with_people: WITH_PEOPLE_ARG,
  items: { ...ITEMS_ARG, type: ['array', 'null'], description: `${ITEMS_ARG.description} Replaces the whole breakdown; [] or null clears it.` },
  history_only: HISTORY_ONLY,
  bill: S('The bill this entry paid (its id from list_bills, or its exact title). This only links it, for past payments: the bill\'s schedule doesn\'t move (pay_bill with "entry" moves it). An empty string unlinks it.'),
}

type PartyRefs = { place?: string | null; person?: string | null; with_people?: string[] }

/**
 * Everything update_entry checks, without writing anything: the entry, its patch, and the place and person names
 * still to look up. resolveParties adds new names afterwards, so update_entries can check every change first.
 */
function entryPatch(a: Args, d: Data): { t: Tx; patch: Partial<Tx>; parties: PartyRefs } {
  const id = text(a, 'id', { required: true })
  const t = d.transactions.find((x) => x.id === id)
  if (!t) throw new ToolError('No entry with that id. Find it with list_entries.')
  const patch: Partial<Tx> = {}
  const amount = money(a, 'amount')
  if (amount != null) {
    if (t.debt_id) throw new ToolError('This entry belongs to a loan; delete it with delete_entry and record the payment again with record_loan_payment (or change the loan with update_loan), so the loan\'s balance stays right.')
    if (iousOf(t.id, d.debts).length) throw new ToolError("Change a split's shares in the app, or delete it and add it again (delete_entry, then add_entry with split).")
    patch.amount = amount
  }
  const isSplitEntry = iousOf(t.id, d.debts).length > 0
  if (isSplitEntry) {
    if (a.kind !== undefined && a.kind !== t.kind) throw new ToolError("A split can't change kind.")
    if (flag(a, 'history_only') != null) throw new ToolError("A split can't become history-only.")
  }
  const date = day(a, 'date')
  if (date) patch.occurred_on = date
  // moved to another day: it joins that day's top until it's arranged there, as in the app
  if (date && date !== t.occurred_on && t.day_order != null) patch.day_order = null
  if (text(a, 'account')) patch.account_id = pickAccount(d, text(a, 'account')!).id
  if (text(a, 'to_account')) {
    if (t.kind !== 'transfer') throw new ToolError('Only transfers have a "to_account".')
    patch.to_account_id = pickAccount(d, text(a, 'to_account')!, 'to_account').id
  }
  if (t.kind === 'transfer' && (patch.account_id ?? t.account_id) === (patch.to_account_id ?? t.to_account_id)) throw new ToolError('A transfer needs two different accounts.')
  if (text(a, 'category')) {
    if (t.kind !== 'expense' && t.kind !== 'income' && t.kind !== 'giving') throw new ToolError(`A ${KIND_LABEL[t.kind]} has no category.`)
    patch.category_id = pickCategory(d, text(a, 'category')!, t.kind).id
  }
  if (typeof a.note === 'string') patch.note = text(a, 'note', { max: 200 })
  if (typeof a.details === 'string') patch.details = text(a, 'details', { max: 2000 })
  const picture = pictureArg(a, d)
  if (picture !== undefined) patch.picture = picture
  const history = flag(a, 'history_only')
  if (history != null) patch.affects_balance = !history
  if (a.bill !== undefined) {
    const ref = text(a, 'bill')
    if (!ref) patch.recurring_id = null
    else {
      const bill = pickById(d.recurring, ref, 'bill', (r) => r.title, 'list_bills')
      billFits(bill, t)
      patch.recurring_id = bill.id
    }
  }
  // where, who and the breakdown
  const wantsParties = a.place !== undefined || a.person !== undefined || a.with_people !== undefined || a.items !== undefined
  if (wantsParties && !HAS_PARTIES.includes(t.kind)) throw new ToolError(`A ${KIND_LABEL[t.kind]} has no place, person or items; only spending, income and giving do.`)
  const parties: PartyRefs = {}
  for (const kind of ['place', 'person'] as const) {
    if (a[kind] !== undefined) parties[kind] = text(a, kind, { max: kind === 'place' ? 80 : 60 })
  }
  const others = peopleArg(a)
  if (others) parties.with_people = others
  const items = itemsArg(a, d, t.kind)
  if (items) patch.items = items.length ? items : null
  const finalItems = patch.items !== undefined ? patch.items : t.items
  if (finalItems?.length && ('amount' in patch || 'items' in patch)) itemsFit(finalItems, patch.amount ?? t.amount)
  if (!Object.keys(patch).length && !Object.keys(parties).length) throw new ToolError('Nothing to change: give at least one of amount, date, account, to_account, category, note, details, picture, place, person, with_people, items, history_only or bill.')
  return { t, patch, parties }
}

/** Looks up (or adds) the named place and person and puts them in the patch. Returns what it added. */
async function resolveParties(d: Data, db: Db, parties: PartyRefs, patch: Partial<Tx>, made: Map<string, string>, t?: Tx): Promise<string[]> {
  const added: string[] = []
  for (const kind of ['place', 'person'] as const) {
    if (!(kind in parties)) continue
    const p = await partyFor(d, db, kind, parties[kind] ?? null, made)
    patch[kind === 'place' ? 'place_id' : 'person_id'] = p?.id ?? null
    if (p?.added) added.push(`${kind} "${p.name}"`)
  }
  if (parties.with_people) {
    const first = 'person_id' in patch ? patch.person_id : t?.person_id
    patch.with_people = await withPeopleIds(d, db, parties.with_people, first, made, added)
  }
  if ('person_id' in patch || parties.with_people) settlePeople(t, patch)
  return added
}

/**
 * A split's IOUs lent money out of the account it was paid from: when the entry's account or day changes, the opening
 * rows of the IOUs owed to me follow (never a repayment, and nothing for an "I owe" split), and the IOUs start on the new day.
 */
async function moveSplitRows(db: Db, d: Data, t: Tx, patch: Partial<Tx>): Promise<void> {
  const acct = patch.account_id && patch.account_id !== t.account_id ? patch.account_id : undefined
  const on = patch.occurred_on && patch.occurred_on !== t.occurred_on ? patch.occurred_on : undefined
  if (!acct && !on) return
  const owed = iousOf(t.id, d.debts).filter((x) => x.direction === 'owed_to_me')
  const ids = new Set(owed.map((x) => x.id))
  if (on) for (const x of iousOf(t.id, d.debts)) await db.update('debts', x.id, { started_on: on })
  for (const row of d.transactions) {
    if (row.kind !== 'debt_out' || !row.debt_id || !ids.has(row.debt_id)) continue
    const move = { ...(acct && { account_id: acct }), ...(on && { occurred_on: on }) }
    await db.update('transactions', row.id, move)
    Object.assign(row, move)
  }
}

const updateEntry: Tool = {
  name: 'update_entry',
  title: 'Correct an entry',
  description:
    'Fix or fill in an entry found with list_entries: its amount, date, account, category, note (its title), details (longer context), place, person, items, or whether it is history only (history_only: true stops it moving a balance; false makes it count again). An empty place or person clears it; items replace the whole breakdown (an empty list clears it). To make different changes to many entries, use update_entries; to tag many with the same place or person, tag_entries. The kind can\'t change; to change it, delete_entry and record it again.',
  inputSchema: obj({ id: S('The entry\'s id.'), ...ENTRY_FIELDS }, ['id']),
  readOnly: false,
  async run(a, { db }) {
    const d = await db.load()
    const { t, patch, parties } = entryPatch(a, d)
    const added = await resolveParties(d, db, parties, patch, new Map(), t)
    const saved = await db.update('transactions', t.id, patch)
    await moveSplitRows(db, d, t, patch)
    const n = names(d)
    return { before: entryView(t, n), after: entryView(saved, n), ...(added.length && { added }), ...balancesAfter(d, t, saved, patch, n) }
  },
}

const updateEntries: Tool = {
  name: 'update_entries',
  title: 'Correct many entries',
  description:
    'Make different changes to many entries in one call, such as giving dozens of entries their items during a review. Each change is an object with the entry\'s id and the same fields as update_entry. Every change is checked before anything is saved: if one is wrong, nothing is saved and the error says which. Up to 100 at a time.',
  inputSchema: obj({
    changes: { type: 'array', minItems: 1, maxItems: 100, description: 'One object per entry: {"id": "…", then the fields to change}.', items: obj({ id: S('The entry\'s id.'), ...ENTRY_FIELDS }, ['id']) },
  }, ['changes']),
  readOnly: false,
  async run(a, { db }) {
    if (!Array.isArray(a.changes) || !a.changes.length) throw new ToolError('"changes" should be a list like [{"id": "…", "items": [{"name": "Rice", "amount": 50}]}].')
    if (a.changes.length > 100) throw new ToolError('At most 100 changes at a time.')
    const d = await db.load()
    const seen = new Set<string>()
    const planned = (a.changes as unknown[]).map((raw, i) => {
      const label = `Change ${i + 1} (${raw && typeof raw === 'object' && typeof (raw as Args).id === 'string' ? (raw as Args).id : 'no id'})`
      try {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ToolError('it should be an object with an "id".')
        const p = entryPatch(raw as Args, d)
        if (seen.has(p.t.id)) throw new ToolError('this entry is already in the list; put all its changes in one object.')
        seen.add(p.t.id)
        return p
      } catch (e) {
        if (e instanceof ToolError) throw new ToolError(`${label}: ${e.message} Nothing was saved.`)
        throw e
      }
    })
    const made = new Map<string, string>()
    const added: string[] = []
    for (const p of planned) added.push(...(await resolveParties(d, db, p.parties, p.patch, made, p.t)))
    const results: { id: string; changed: string[] }[] = []
    let written = 0
    for (const { t, patch } of planned) {
      const diff = Object.fromEntries(Object.entries(patch).filter(([k, v]) => JSON.stringify(t[k as keyof Tx] ?? null) !== JSON.stringify(v ?? null))) as Partial<Tx>
      if (Object.keys(diff).length) await db.update('transactions', t.id, diff)
      await moveSplitRows(db, d, t, diff)
      if (Object.keys(diff).length) written++
      results.push({ id: t.id, changed: Object.keys(diff).filter((k) => k !== 'day_order').map((k) => CHANGED_NAME[k] ?? k) })
    }
    const changed = written
    return { entries: planned.length, changed, already_so: planned.length - changed, results, ...(added.length && { added: [...new Set(added)] }) }
  },
}

/** The balances an update moved, if it moved any. */
function balancesAfter(d: Data, t: Tx, saved: Tx, patch: Partial<Tx>, n: Names) {
  const balancesMoved = ['amount', 'account_id', 'to_account_id', 'affects_balance'].some((k) => k in patch)
  if (!balancesMoved) return {}
  const bal = balances(d.accounts, d.transactions.map((x) => (x.id === t.id ? saved : x)))
  const touched = [...new Set([t.account_id, t.to_account_id, saved.account_id, saved.to_account_id])].filter(Boolean) as string[]
  return { balances_now: Object.fromEntries(touched.map((id) => [n.account.get(id) ?? id, bal.get(id) ?? 0])) }
}

const tagEntries: Tool = {
  name: 'tag_entries',
  title: 'Tag entries with a place or person',
  description:
    'Set the place (store) and/or person on many entries at once, e.g. every November entry from SM, so they show up in Activity → Insights. Find the ids with list_entries (untagged: "place" lists the ones with none yet). Only spending, income and giving can carry them. A new name is added once. An empty string clears it. Nothing else on the entries changes.',
  inputSchema: obj({
    ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 300, description: 'The entries\' ids.' },
    place: { ...PLACE_ARG, description: `${PLACE_ARG.description} An empty string clears it.` },
    person: { ...PERSON_ARG, description: `${PERSON_ARG.description} An empty string clears it.` },
  }, ['ids']),
  readOnly: false,
  async run(a, { db }) {
    if (!Array.isArray(a.ids) || !a.ids.length || !a.ids.every((x) => typeof x === 'string')) throw new ToolError('"ids" should be a list of entry ids.')
    if (a.ids.length > 300) throw new ToolError('At most 300 entries at a time.')
    if (a.place === undefined && a.person === undefined) throw new ToolError('Give a place, a person, or both.')
    const d = await db.load()
    const ids = [...new Set(a.ids as string[])]
    const byId = new Map(d.transactions.map((t) => [t.id, t]))
    const unknown = ids.filter((id) => !byId.has(id))
    if (unknown.length) throw new ToolError(`No entries with these ids: ${unknown.slice(0, 10).join(', ')}. Find them with list_entries.`)
    const wrong = ids.map((id) => byId.get(id)!).filter((t) => !HAS_PARTIES.includes(t.kind))
    if (wrong.length) throw new ToolError(`Only spending, income and giving carry a place or person. Leave out: ${wrong.slice(0, 10).map((t) => `${t.id} (${KIND_LABEL[t.kind]})`).join(', ')}.`)
    const made = new Map<string, string>()
    const patch: Partial<Tx> = {}
    const added: string[] = []
    for (const kind of ['place', 'person'] as const) {
      if (a[kind] === undefined) continue
      const p = await partyFor(d, db, kind, text(a, kind, { max: kind === 'place' ? 80 : 60 }), made)
      patch[kind === 'place' ? 'place_id' : 'person_id'] = p?.id ?? null
      if (p?.added) added.push(`${kind} "${p.name}"`)
    }
    let changed = 0
    for (const id of ids) {
      const t = byId.get(id)!
      const own: Partial<Tx> = { ...patch }
      if ('person_id' in own) settlePeople(t, own)
      const diff = Object.fromEntries(Object.entries(own).filter(([k, v]) => k === 'with_people' ? JSON.stringify(t.with_people ?? []) !== JSON.stringify(v) : t[k as keyof Tx] !== v))
      if (!Object.keys(diff).length) continue
      await db.update('transactions', id, diff)
      changed++
    }
    const n = names(d)
    return {
      tagged: ids.length,
      changed,
      already_so: ids.length - changed,
      ...(patch.place_id !== undefined && { place: patch.place_id ? n.place.get(patch.place_id) ?? null : null }),
      ...(patch.person_id !== undefined && { person: patch.person_id ? n.person.get(patch.person_id) ?? null : null }),
      ...(added.length && { added }),
    }
  },
}

const payBill: Tool = {
  name: 'pay_bill',
  title: 'Mark a bill paid',
  description:
    'Record a bill (or regular income) as paid or received, the way the app\'s "Mark paid" does: it saves the entry and moves the bill to its next due date. A card payment records a transfer from the paying account to the card. A bill with payments_left counts down, and the last payment finishes it. Amount and account default to the bill\'s own. With "entry", an entry already recorded becomes the payment instead of a new one.',
  inputSchema: obj({
    bill: S('The bill\'s id (from list_bills) or its exact title.'),
    account: S('Account it was paid from (default: the bill\'s account).'),
    amount: N('Amount actually paid, if different this time.'),
    date: DATE('When it was paid (default today).'),
    history_only: HISTORY_ONLY,
    entry: S('An entry already recorded that was this payment (its id from list_entries). It is linked to the bill instead of a new entry being saved, and the bill moves on the same way. Leave out account, amount, date and history_only with it.'),
  }, ['bill']),
  readOnly: false,
  async run(a, { db, today }) {
    const d = await db.load()
    const bill = pickById(d.recurring, text(a, 'bill'), 'bill', (r) => r.title, 'list_bills')
    if (!bill.active) {
      throw new ToolError(bill.payments_left === 0
        ? `"${bill.title}" is fully paid. If more payments came up, give it payments_left with update_bill first.`
        : `"${bill.title}" is paused; resume it with update_bill (paused: false) first.`)
    }
    let saved: Tx
    let adopted = false
    const entryId = text(a, 'entry')
    if (entryId) {
      if (['account', 'amount', 'date', 'history_only'].some((k) => a[k] != null && a[k] !== '' && a[k] !== false)) throw new ToolError('With "entry", leave out account, amount, date and history_only: the entry already has them (change them with update_entry).')
      const t = d.transactions.find((x) => x.id === entryId)
      if (!t) throw new ToolError('No entry with that id. Find it with list_entries.')
      if (t.recurring_id) throw new ToolError(`That entry is already a payment of "${names(d).bill.get(t.recurring_id) ?? 'another bill'}".${t.recurring_id === bill.id ? ' To move the bill on for it, unlink it first (update_entry with bill: "") and call pay_bill with entry again, or set next_due with update_bill.' : ''}`)
      billFits(bill, t)
      adopted = true
      saved = await db.update('transactions', t.id, { recurring_id: bill.id, ...(!t.note && { note: bill.title }) })
    } else {
      const card = bill.kind === 'transfer'
      const ref = text(a, 'account')
      const account = ref ? pickAccount(d, ref) : d.accounts.find((x) => x.id === bill.account_id) ?? d.accounts.find((x) => !x.archived && x.id !== bill.to_account_id)
      if (!account) throw new ToolError('Add an account first (add_account), so Manna knows where the money came from.')
      if (card && (!bill.to_account_id || bill.to_account_id === account.id)) throw new ToolError('A card payment needs a card (to_card on update_bill) and a different account to pay from.')
      saved = await db.insert('transactions', {
        kind: bill.kind,
        amount: money(a, 'amount') ?? bill.amount,
        occurred_on: day(a, 'date', today)!,
        account_id: account.id,
        to_account_id: card ? bill.to_account_id! : null,
        category_id: card ? null : bill.category_id,
        debt_id: null,
        recurring_id: bill.id,
        note: bill.title,
        ...historyRow(a),
      })
    }
    const next = nextDue(bill)
    const left = bill.payments_left == null ? null : Math.max(0, bill.payments_left - 1)
    await db.update('recurring', bill.id, { next_due: next, ...(left != null && { payments_left: left }), ...(left === 0 && { active: false }) })
    return {
      ...(adopted ? { linked: entryView(saved, names(d)) } : { recorded: entryView(saved, names(d)) }),
      bill: bill.title,
      was_due: bill.next_due,
      ...(left === 0 ? { finished: 'that was the last payment; the bill is fully paid and stops reminding' } : { next_due: next }),
      ...(left != null && left > 0 && { payments_left: left }),
    }
  },
}

const recordLoan: Tool = {
  name: 'record_loan',
  title: 'Record a loan',
  description:
    'A new loan either way: "lent" when the person gave someone money to pay back, "borrowed" when someone lent to them. Adds the other person if they are new. With an account, it also records the money leaving (lent) or arriving (borrowed); with history_only too, that entry is kept for the record without changing the balance (the balance already reflects it). Leave the account out only for an old loan whose money was never in a tracked account.',
  inputSchema: obj({
    direction: S('Which way.', { enum: ['lent', 'borrowed'] }),
    person: S('The other person\'s name.', { maxLength: 60 }),
    amount: N('Pesos.'),
    account: S('Account the money left or arrived in.'),
    title: S('Short label (default "Loan to <name>" / "Borrowed from <name>").', { maxLength: 80 }),
    date: DATE('When it happened (default today).'),
    due_on: DATE('When it should be paid back, if agreed.'),
    note: S('Anything else worth keeping.', { maxLength: 300 }),
    history_only: HISTORY_ONLY,
  }, ['direction', 'person', 'amount']),
  readOnly: false,
  async run(a, { db, today }) {
    const d = await db.load()
    const direction = oneOf(a, 'direction', ['lent', 'borrowed'] as const)
    const who = text(a, 'person', { required: true, max: 60 })!
    const amount = money(a, 'amount', { required: true })!
    const account = text(a, 'account') ? pickAccount(d, text(a, 'account')!) : null
    const history = historyRow(a)
    if (!account && 'affects_balance' in history) throw new ToolError('"history_only" needs an account: it marks the money movement, and without an account none is recorded.')
    const started_on = day(a, 'date', today)!
    const due_on = day(a, 'due_on')
    if (due_on && due_on < started_on) throw new ToolError('"due_on" is before the loan started.')
    const title = text(a, 'title', { max: 80 }) ?? (direction === 'lent' ? `Loan to ${who}` : `Borrowed from ${who}`)
    let person = d.people.find((p) => lower(p.name) === lower(who))
    const newPerson = !person
    if (!person) person = await db.insert('people', { name: who, note: null })
    const debt = await db.insert('debts', {
      person_id: person.id,
      direction: direction === 'lent' ? 'owed_to_me' : 'i_owe',
      title,
      principal: amount,
      started_on,
      due_on,
      note: text(a, 'note', { max: 300 }),
      closed_at: null,
    })
    let entry: Tx | null = null
    if (account) {
      entry = await db.insert('transactions', {
        kind: direction === 'lent' ? 'debt_out' : 'debt_in',
        amount,
        occurred_on: started_on,
        account_id: account.id,
        to_account_id: null,
        category_id: null,
        debt_id: debt.id,
        recurring_id: null,
        note: title,
        ...history,
      })
    }
    const all = { ...d, people: newPerson ? [...d.people, person] : d.people, debts: [...d.debts, debt], transactions: entry ? [...d.transactions, entry] : d.transactions }
    return {
      recorded: loanView(debt, all, names(all), today),
      ...(newPerson && { added_person: person.name }),
      money_moved: entry ? entryView(entry, names(all)) : 'no account given, so no money movement was recorded',
    }
  },
}

const recordLoanPayment: Tool = {
  name: 'record_loan_payment',
  title: 'Record a loan payment',
  description:
    'Money paid back on a loan, either to the person (they repaid what they borrowed) or by them (they repaid someone). The loan closes itself once nothing is left. Use the loan id from list_loans.',
  inputSchema: obj({
    loan: S('The loan\'s id (from list_loans).'),
    amount: N('Pesos paid back this time.'),
    account: S('Account the money arrived in (repaid to me) or left (I repaid).'),
    date: DATE('When (default today).'),
    history_only: HISTORY_ONLY,
  }, ['loan', 'amount', 'account']),
  readOnly: false,
  async run(a, { db, today }) {
    const d = await db.load()
    const loan = pickById(d.debts, text(a, 'loan'), 'loan', (x) => x.title, 'list_loans')
    if (loan.closed_at) throw new ToolError(`"${loan.title}" is already closed. Reopen it with update_loan (closed: false) if more money changed hands.`)
    const amount = money(a, 'amount', { required: true })!
    const left = debtLeft(loan, d.transactions)
    if (amount > left + 0.005) throw new ToolError(`Only ₱${left} is left on "${loan.title}". Record ₱${left} or less, or record the extra separately.`)
    const account = pickAccount(d, text(a, 'account', { required: true })!)
    const entry = await db.insert('transactions', {
      kind: loan.direction === 'owed_to_me' ? 'debt_in' : 'debt_out',
      amount,
      occurred_on: day(a, 'date', today)!,
      account_id: account.id,
      to_account_id: null,
      category_id: null,
      debt_id: loan.id,
      recurring_id: null,
      note: loan.title,
      ...historyRow(a),
    })
    let closed = loan
    if (left - amount <= 0.005) closed = await db.update('debts', loan.id, { closed_at: new Date().toISOString() })
    const all = { ...d, debts: d.debts.map((x) => (x.id === loan.id ? closed : x)), transactions: [...d.transactions, entry] }
    return { recorded: entryView(entry, names(all)), loan: loanView(closed, all, names(all), today) }
  },
}

const resolveIou: Tool = {
  name: 'resolve_iou',
  title: 'Settle up an IOU another way',
  description:
    'Deal with an IOU from a split (see list_loans status "to_settle") without paying it back: "make_loan" turns it into an ordinary loan (optionally with a due date), and "let_go" gives it up. Letting go of money owed to me closes the IOU and records what was left as spending in the same category (as: "expense", the default) or as giving (as: "giving", no category); it is history only, so balances don\'t change. Letting go of money I owe just closes it. To pay one back, use record_loan_payment.',
  inputSchema: obj({
    loan: S('The IOU\'s id (from list_loans).'),
    action: S('What to do.', { enum: ['make_loan', 'let_go'] }),
    due_on: DATE('make_loan only: when it should be paid back, if agreed.'),
    as: S('let_go of money owed to me only: record what was left as spending (default) or as giving.', { enum: ['expense', 'giving'] }),
  }, ['loan', 'action']),
  readOnly: false,
  async run(a, { db, today }) {
    const d = await db.load()
    const loan = pickById(d.debts, text(a, 'loan'), 'loan', (x) => x.title, 'list_loans')
    const action = oneOf(a, 'action', ['make_loan', 'let_go'] as const)
    if (loan.kind !== 'split') throw new ToolError(`"${loan.title}" is an ordinary loan, not an IOU from a split. Use record_loan_payment or update_loan.`)
    if (loan.closed_at) throw new ToolError('This one is already settled or let go.')
    if (action === 'make_loan') {
      const due_on = day(a, 'due_on')
      if (due_on && due_on < loan.started_on) throw new ToolError('"due_on" is before it started.')
      const saved = await makeLoan(db, loan, due_on)
      const after = { ...d, debts: d.debts.map((x) => (x.id === loan.id ? saved : x)) }
      return { made_a_loan: loanView(saved, after, names(after), today, true) }
    }
    const as = oneOf(a, 'as', ['expense', 'giving'] as const, 'expense')
    const { debt, entry } = await letGo(db, loan, as, today)
    const all = { ...d, debts: d.debts.map((x) => (x.id === loan.id ? debt : x)), transactions: entry ? [...d.transactions, entry] : d.transactions }
    return {
      let_go: loanView(debt, all, names(all), today, true),
      ...(entry ? { recorded: entryView(entry, names(all)) } : { recorded: 'nothing: there was nothing left to count' }),
    }
  },
}

const addToGoal: Tool = {
  name: 'add_to_goal',
  title: 'Add to a savings goal',
  description: 'Set money aside for a savings goal, or take some back out with a negative amount. If the person keeps goal money in a savings account (as the app does by default), also give move_from and move_to: it then records the transfer too (e.g. GCash → their savings account when adding, savings → GCash when taking out), so the money stops looking spendable. Without them it only tracks the goal.',
  inputSchema: obj({
    goal: S('The goal\'s id (from list_goals) or its exact name.'),
    amount: N('Pesos to add; negative to take out.'),
    move_from: S('Optional: the account the money leaves (adding: e.g. GCash; taking out: the savings account).'),
    move_to: S('Optional: the account it goes to (adding: the savings account; taking out: e.g. GCash).'),
    date: DATE('When (default today).'),
    note: S('Optional note.', { maxLength: 200 }),
  }, ['goal', 'amount']),
  readOnly: false,
  async run(a, { db, today }) {
    const d = await db.load()
    const goal = pickById(d.goals, text(a, 'goal'), 'goal', (g) => g.name, 'list_goals')
    if (goal.closed_at) throw new ToolError(`"${goal.name}" is closed.`)
    const amount = money(a, 'amount', { required: true, allowNegative: true })!
    const saved = goalSaved(goal, d.goal_entries)
    if (amount < 0 && -amount > saved + 0.005) throw new ToolError(`Only ₱${saved} is set aside for "${goal.name}".`)
    const fromRef = text(a, 'move_from')
    const toRef = text(a, 'move_to')
    if (Boolean(fromRef) !== Boolean(toRef)) throw new ToolError('Give both move_from and move_to to move the money, or neither to only track the goal.')
    const from = fromRef ? pickAccount(d, fromRef, 'move_from') : null
    const to = toRef ? pickAccount(d, toRef, 'move_to') : null
    if (from && to && from.id === to.id) throw new ToolError('move_from and move_to should be different accounts.')
    const on = day(a, 'date', today)!
    const entry = await db.insert('goal_entries', { goal_id: goal.id, amount, occurred_on: on, note: text(a, 'note', { max: 200 }) })
    let moved: Tx | null = null
    if (from && to) {
      try {
        moved = await db.insert('transactions', {
          kind: 'transfer', amount: Math.abs(amount), occurred_on: on, account_id: from.id, to_account_id: to.id, category_id: null,
          debt_id: null, recurring_id: null, note: amount > 0 ? `${goal.name} goal` : `From the ${goal.name} goal`,
        })
      } catch (err) {
        // the goal and the money move together, or not at all
        await db.remove('goal_entries', entry.id).catch(() => {})
        throw err
      }
    }
    const after = moved ? balances(d.accounts, [...d.transactions, moved]) : null
    return {
      recorded: { goal: goal.name, amount: entry.amount, date: entry.occurred_on, note: entry.note },
      ...(moved && after && { moved: { from: from!.name, to: to!.name, amount: moved.amount, balances_now: { [from!.name]: after.get(from!.id), [to!.name]: after.get(to!.id) } } }),
      goal: goalView(goal, { ...d, goal_entries: [...d.goal_entries, entry] }, today),
    }
  },
}

const addNote: Tool = {
  name: 'add_note',
  title: 'Note something for KATY',
  description:
    'Keep something in mind without moving money, the way telling KATY "take note…" does: someone asked for help or a loan and it isn\'t decided, a promise, a reminder. It shows on the app\'s Today screen on its reminder day.',
  inputSchema: obj({
    body: S('The thing to remember, in the person\'s words, tidied.', { maxLength: 500 }),
    person: S('Who it\'s about, if anyone.', { maxLength: 60 }),
    amount: N('Pesos, if an amount was mentioned.'),
    remind_on: DATE('Day to bring it up again.'),
  }, ['body']),
  readOnly: false,
  async run(a, { db, today }) {
    const saved = await db.insert('notes', {
      body: text(a, 'body', { required: true, max: 500 })!,
      person: text(a, 'person', { max: 60 }),
      amount: money(a, 'amount'),
      remind_on: day(a, 'remind_on'),
      done_at: null,
    })
    return { recorded: noteView(saved, today) }
  },
}

const updateNote: Tool = {
  name: 'update_note',
  title: 'Update or settle a note',
  description: 'Tick a note off once it\'s settled (done: true), reopen it, move its reminder day, or reword it.',
  inputSchema: obj({
    id: S('The note\'s id (from list_notes).'),
    done: { type: 'boolean', description: 'true once settled or no longer needed; false to reopen.' },
    remind_on: S('New reminder day YYYY-MM-DD, or an empty string to clear it.'),
    body: S('New wording.', { maxLength: 500 }),
  }, ['id']),
  readOnly: false,
  async run(a, { db, today }) {
    const d = await db.load()
    const note = d.notes.find((x) => x.id === text(a, 'id', { required: true }))
    if (!note) throw new ToolError('No note with that id. Find it with list_notes.')
    const patch: Partial<Note> = {}
    if (typeof a.done === 'boolean') patch.done_at = a.done ? (note.done_at ?? new Date().toISOString()) : null
    if (a.remind_on === '' || a.remind_on === null) patch.remind_on = null
    else if (a.remind_on != null) patch.remind_on = day(a, 'remind_on')
    if (a.body != null) patch.body = text(a, 'body', { required: true, max: 500 })!
    if (!Object.keys(patch).length) throw new ToolError('Nothing to change: give done, remind_on or body.')
    const saved = await db.update('notes', note.id, patch)
    return { before: noteView(note, today), after: noteView(saved, today) }
  },
}

export const TOOLS: Tool[] = [
  overview, getSetup, listEntries, spendingReport, listBills, listLoans, listGoals, listNotes,
  addEntry, updateEntry, updateEntries, tagEntries, payBill, recordLoan, recordLoanPayment, resolveIou, addToGoal, addNote, updateNote,
]
