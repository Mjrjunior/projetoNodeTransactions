// eslint-disable-next-line
import { Knex } from 'knex'

declare module 'knex/types/tables' {
  export interface Tables {
    transactions: Knex.CompositeTableType<
      {
        id: string
        title: string
        amount_cents: number | string
        created_at: string
        session_id: string | null
      },
      {
        id: string
        title: string
        amount_cents: number
        created_at?: string
        session_id?: string | null
      },
      Partial<{
        title: string
        amount_cents: number
        session_id: string | null
      }>
    >
  }
}
