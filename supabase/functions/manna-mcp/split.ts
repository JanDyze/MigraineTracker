// Split and settle: the money rules for shared expenses, as the app keeps them (Manna app/src/lib/split.ts), written
// against the connector's Db. IOUs are debts with kind 'split'. Keep the two in step.
import { type Data, type Debt, type Tx, addDays, debtLeft, debtPaid } from './money.ts'
import { type Db, ToolError } from './tools.ts'

export type Share = { person: string; amount: number }
export type SplitDraft = {
  paidBy: 'me' | string
  shares: Share[]
  myShare: number
}

const cents = (n: number) => Math.round(n * 100)
const round2 = (n: number) => Math.round(n * 100) / 100
const isSplit = (d: Debt) => d.kind === 'split'

const money2 = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const money0 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })
const peso = (n: number) => `₱${(Math.round(Math.abs(n) * 100) % 100 !== 0 ? money2 : money0).format(Math.abs(n))}`

/** Equal shares of total among me and n others, in centavos; leftover centavos go to me first. Returns [me, ...others]. */
export function equalShares(total: number, others: number): number[] {
  const n = Math.max(0, Math.floor(others)) + 1
  const all = cents(total)
  const base = Math.floor(all / n)
  const extra = all - base * n
  return Array.from({ length: n }, (_, i) => (base + (i < extra ? 1 : 0)) / 100)
}

/** The reason a split can't be saved, in plain words, or null. */
export function splitProblem(total: number, s: SplitDraft): string | null {
  if (!(total > 0)) return 'Enter the total first.'
  if (!Number.isFinite(s.myShare) || s.shares.some((x) => !Number.isFinite(x.amount))) return 'Enter each share as an amount.'
  if (s.myShare < 0) return "Your share can't be less than 0."
  if (s.paidBy === 'me') {
    if (s.shares.length === 0) return 'Add the people you split it with.'
    if (s.shares.some((x) => !(x.amount > 0))) return 'Everyone you split with needs a share above 0.'
    const sum = round2(s.shares.reduce((a, x) => a + x.amount, 0) + s.myShare)
    if (Math.abs(sum - total) >= 0.005) {
      const diff = round2(total - sum)
      return diff > 0 ? `The shares are ${peso(diff)} short of the total.` : `The shares are ${peso(-diff)} over the total.`
    }
    return null
  }
  if (!(s.myShare > 0)) return 'Your share has to be more than 0 when someone else paid.'
  if (s.myShare > total + 0.005) return "Your share can't be more than the total."
  return null
}

/** IOUs that came from an entry. */
export const iousOf = (entryId: string, debts: Debt[]): Debt[] => debts.filter((d) => isSplit(d) && d.entry_id === entryId)

/** Open IOUs open for 7 days or more, oldest first (kept in step with the app; the connector doesn't nag). */
export function staleIous(debts: Debt[], txs: Tx[], on: string): Debt[] {
  const cutoff = addDays(on, -7)
  return debts
    .filter((d) => isSplit(d) && !d.closed_at && d.started_on <= cutoff && debtLeft(d, txs) > 0.005)
    .sort((a, b) => a.started_on.localeCompare(b.started_on))
}

const nameOf = (d: Data, personId: string) => d.people.find((p) => p.id === personId)?.name ?? 'Someone'

/** Writes through the Db and keeps the in-memory copy in step, so later steps see what earlier ones made. */
function writer(db: Db, d: Data) {
  return {
    async insert<T extends 'transactions' | 'debts'>(table: T, row: Partial<Data[T][number]>): Promise<Data[T][number]> {
      const saved = await db.insert(table, row as never)
      ;(d[table] as unknown[]).push(saved)
      return saved as Data[T][number]
    },
    async remove(table: 'transactions' | 'debts', id: string): Promise<void> {
      await db.remove(table, id)
      const list = d[table] as { id: string }[]
      const i = list.findIndex((r) => r.id === id)
      if (i >= 0) list.splice(i, 1)
    },
  }
}

export type SplitResult = { expense: Tx | null; debts: Debt[]; moneyRows: Tx[]; createdPeople: string[] }

/**
 * Saves an expense as a split. `d` is the loaded data (it is updated as rows are made). On a failure partway through,
 * what was made is removed (money rows, then IOUs, then the expense) and the error is rethrown.
 */
export async function saveSplit(
  db: Db,
  d: Data,
  base: Partial<Tx> & { amount: number; account_id: string; occurred_on: string },
  draft: SplitDraft,
  resolvePerson: (ref: string) => Promise<{ id: string; created: boolean }>,
): Promise<SplitResult> {
  const s: SplitDraft = { ...draft, myShare: round2(draft.myShare), shares: draft.shares.map((x) => ({ ...x, amount: round2(x.amount) })) }
  const problem = splitProblem(base.amount, s)
  if (problem) throw new ToolError(problem)
  const w = writer(db, d)
  const out: SplitResult = { expense: null, debts: [], moneyRows: [], createdPeople: [] }
  try {
    await saveParts(w, d, base, s, resolvePerson, out)
    return out
  } catch (e) {
    // Remove what this call made, newest first: money rows, then IOUs, then the expense. People can't be removed here.
    for (const t of [...out.moneyRows].reverse()) await w.remove('transactions', t.id).catch(() => {})
    for (const x of [...out.debts].reverse()) await w.remove('debts', x.id).catch(() => {})
    if (out.expense) await w.remove('transactions', out.expense.id).catch(() => {})
    throw e
  }
}

async function saveParts(
  w: ReturnType<typeof writer>,
  d: Data,
  base: Partial<Tx> & { amount: number; account_id: string; occurred_on: string },
  s: SplitDraft,
  resolvePerson: (ref: string) => Promise<{ id: string; created: boolean }>,
  out: SplitResult,
): Promise<void> {
  const resolve = async (ref: string) => {
    const r = await resolvePerson(ref)
    if (r.created) out.createdPeople.push(r.id)
    return r.id
  }
  const catName = d.categories.find((c) => c.id === base.category_id)?.name
  const title = ((base.note ?? '').trim() || catName || 'Split').slice(0, 80).trim()
  const { amount: total, ...rest } = base
  void total

  if (s.paidBy === 'me') {
    const ids: string[] = []
    for (const x of s.shares) ids.push(await resolve(x.person))
    let entryId: string | null = null
    if (s.myShare > 0) {
      const tx = await w.insert('transactions', {
        ...rest,
        kind: base.kind ?? 'expense',
        amount: s.myShare,
        person_id: ids[0],
        with_people: ids.length > 1 ? ids.slice(1) : [],
      } as Partial<Tx>)
      entryId = tx.id
      out.expense = tx
    }
    for (let i = 0; i < s.shares.length; i++) {
      const debt = await w.insert('debts', {
        person_id: ids[i],
        direction: 'owed_to_me',
        kind: 'split',
        entry_id: entryId,
        title,
        principal: s.shares[i].amount,
        started_on: base.occurred_on,
        due_on: null,
        note: null,
        closed_at: null,
      } as Partial<Debt>)
      out.debts.push(debt)
      const row = await w.insert('transactions', {
        kind: 'debt_out',
        amount: s.shares[i].amount,
        occurred_on: base.occurred_on,
        account_id: base.account_id,
        to_account_id: null,
        category_id: null,
        debt_id: debt.id,
        recurring_id: null,
        note: title,
      } as Partial<Tx>)
      out.moneyRows.push(row)
    }
    return
  }

  const payer = await resolve(s.paidBy)
  const tx = await w.insert('transactions', {
    ...rest,
    kind: base.kind ?? 'expense',
    amount: s.myShare,
    person_id: payer,
    with_people: [],
    affects_balance: false,
  } as Partial<Tx>)
  out.expense = tx
  const debt = await w.insert('debts', {
    person_id: payer,
    direction: 'i_owe',
    kind: 'split',
    entry_id: tx.id,
    title,
    principal: s.myShare,
    started_on: base.occurred_on,
    due_on: null,
    note: null,
    closed_at: null,
  } as Partial<Debt>)
  out.debts.push(debt)
}

/** Refuses a change to a split once an IOU has a repayment (that message first) or is closed. */
export function refuseSplitChange(d: Data, ious: Debt[], ending: string): void {
  for (const x of ious) {
    const paid = debtPaid(x, d.transactions)
    if (paid > 0) throw new ToolError(`${nameOf(d, x.person_id)} already paid back ${peso(paid)}. ${ending}`)
  }
  const closed = ious.find((x) => x.closed_at)
  if (closed) throw new ToolError(`${nameOf(d, closed.person_id)}'s share is already settled or let go, so this split can't change.`)
}

/** Deletes a split entry with its IOUs and their money rows. Refused once any IOU has a repayment or is closed. Returns what was removed. */
export async function deleteSplit(db: Db, d: Data, entry: Tx): Promise<{ ious: Debt[]; txIds: string[] }> {
  const ious = iousOf(entry.id, d.debts)
  refuseSplitChange(d, ious, 'Delete that payment first.')
  const w = writer(db, d)
  const txIds: string[] = []
  for (const x of ious) {
    for (const t of d.transactions.filter((t) => t.debt_id === x.id)) {
      await w.remove('transactions', t.id)
      txIds.push(t.id)
    }
    await w.remove('debts', x.id)
  }
  await w.remove('transactions', entry.id)
  txIds.push(entry.id)
  return { ious, txIds }
}

/** Turns an IOU into an ordinary loan with a due date. */
export async function makeLoan(db: Db, debt: Debt, dueOn: string | null): Promise<Debt> {
  return db.update('debts', debt.id, { kind: 'loan', due_on: dueOn })
}

/**
 * Lets an IOU go. Money owed to me becomes a history-only expense (or giving) of what's left; money I owe is just
 * closed. Reads the debt afresh and refuses when it is already closed.
 */
export async function letGo(db: Db, original: Debt, as: 'expense' | 'giving', today: string): Promise<{ debt: Debt; entry: Tx | null }> {
  const data = await db.load()
  const debt = data.debts.find((x) => x.id === original.id)
  if (!debt || debt.closed_at) throw new ToolError('This one is already settled or let go.')
  const left = debtLeft(debt, data.transactions)
  let entry: Tx | null = null
  if (debt.direction === 'owed_to_me' && left > 0.005) {
    const origin = debt.entry_id ? data.transactions.find((t) => t.id === debt.entry_id) : undefined
    const acct = origin?.account_id ?? data.transactions.find((t) => t.debt_id === debt.id)?.account_id ?? data.accounts[0]?.id
    entry = await db.insert('transactions', {
      kind: as,
      amount: left,
      occurred_on: today,
      account_id: acct,
      to_account_id: null,
      category_id: as === 'giving' ? null : (origin?.category_id ?? null),
      debt_id: null,
      recurring_id: null,
      person_id: debt.person_id,
      affects_balance: false,
      note: `${debt.title} · ${nameOf(data, debt.person_id)}'s share`,
    } as Partial<Tx>)
  }
  const note = [debt.note, 'Let go'].filter(Boolean).join(' · ')
  try {
    const closed = await db.update('debts', debt.id, { closed_at: new Date().toISOString(), note })
    return { debt: closed, entry }
  } catch (err) {
    if (entry) await db.remove('transactions', entry.id).catch(() => {})
    throw err
  }
}
