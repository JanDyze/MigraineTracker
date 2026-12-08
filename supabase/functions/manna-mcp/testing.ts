// Test helpers for the connector: a little of someone's Manna in memory, and a Db over it, so tools run as they do
// against Supabase. Run the tests from Manna/app: npm run test:mcp
import type { Data, Tx } from './money.ts'
import { MANAGE_TOOLS } from './manage.ts'
import { type Args, type Ctx, type Db, TOOLS } from './tools.ts'

export const TODAY = '2026-12-08'
export const ACC = { wallet: 'acc-wallet', gcash: 'acc-gcash' }
export const CAT = { food: 'cat-food', transport: 'cat-transport', bills: 'cat-bills', salary: 'cat-salary' }
export const BILL = 'bill-meralco'

export function baseData(): Data {
  return {
    settings: { user_id: 'user-1', currency: 'PHP', tithe_percent: 10, onboarded_at: '2026-11-01T00:00:00Z' },
    accounts: [
      { id: ACC.wallet, name: 'Wallet', kind: 'cash', opening_balance: 1000, sort: 0, archived: false },
      { id: ACC.gcash, name: 'GCash', kind: 'ewallet', opening_balance: 5000, sort: 1, archived: false },
    ],
    categories: [
      { id: CAT.food, name: 'Food', kind: 'expense', icon: 'food', sort: 0, archived: false },
      { id: CAT.transport, name: 'Transport', kind: 'expense', icon: 'transport', sort: 1, archived: false },
      { id: CAT.bills, name: 'Bills', kind: 'expense', icon: 'bolt', sort: 2, archived: false },
      { id: CAT.salary, name: 'Salary', kind: 'income', icon: 'briefcase', sort: 0, archived: false },
    ],
    budgets: [],
    people: [],
    places: [],
    debts: [],
    goals: [],
    goal_entries: [],
    recurring: [
      { id: BILL, title: 'Meralco', kind: 'expense', amount: 1850, account_id: ACC.gcash, category_id: CAT.bills, frequency: 'monthly', every: 1, next_due: '2026-12-06', active: true, note: null, payments_left: null },
    ],
    transactions: [],
    notes: [],
    balance_checks: [],
    gallery: [],
  }
}

let seq = 0
/** An entry with the usual fields filled in: ₱100 of Food from the Wallet on Dec 1. */
export const tx = (p: Partial<Tx> & { id: string }): Tx => ({
  kind: 'expense', amount: 100, occurred_on: '2026-12-01', account_id: ACC.wallet, to_account_id: null, category_id: CAT.food,
  debt_id: null, recurring_id: null, note: null, created_at: `2026-12-01T00:00:00.${String(seq++).padStart(3, '0')}Z`, ...p,
})

export function fakeDb(data: Data = baseData()) {
  let n = 0
  const rows = (table: string) => (data as unknown as Record<string, { id: string }[]>)[table]
  const db: Db = {
    load: async () => structuredClone(data),
    insert: async (table, row) => {
      const saved = { id: `${table}-new-${++n}`, ...row } as { id: string }
      rows(table).push(saved)
      return structuredClone(saved) as never
    },
    update: async (table, id, patch) => {
      const list = rows(table)
      const i = list.findIndex((r) => r.id === id)
      if (i < 0) throw new Error(`no ${table} row ${id}`)
      list[i] = { ...list[i], ...patch }
      return structuredClone(list[i]) as never
    },
    remove: async (table, id) => {
      const list = rows(table)
      const i = list.findIndex((r) => r.id === id)
      if (i >= 0) list.splice(i, 1)
    },
    saveSettings: async (patch) => (data.settings = { ...data.settings, ...patch }),
    photoUrl: async () => null,
    removePhoto: async () => {},
    links: async () => [],
    updateLink: async () => {},
  }
  const ctx: Ctx = { db, today: TODAY }
  /** Run a tool by name, as a client would. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const call = (name: string, args: Args = {}): Promise<any> => {
    const tool = [...TOOLS, ...MANAGE_TOOLS].find((t) => t.name === name)
    if (!tool) throw new Error(`no tool called ${name}`)
    return tool.run(args, ctx)
  }
  return { db, data, call }
}
