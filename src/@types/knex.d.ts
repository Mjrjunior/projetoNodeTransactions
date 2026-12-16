// eslint-disable-next-line
import { Knex } from 'knex'

declare module 'knex/types/tables' {
  export interface Tables {
    sessions: Knex.CompositeTableType<
      {
        id: string
        token_hash: string
        created_at: string | Date
        expires_at: string | Date
      },
      {
        id: string
        token_hash: string
        created_at?: string | Date
        expires_at: string | Date
      },
      Partial<{
        token_hash: string
        expires_at: string | Date
      }>
    >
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
