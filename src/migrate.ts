import fs from 'node:fs/promises'
import path from 'node:path'
import type { Knex } from 'knex'
import { knex } from './database'

export interface CompiledMigrationSpec {
  file: string
  logicalName: string
}

export function createCompiledMigrationSource(
  migrationsDir: string,
): Knex.MigrationSource<CompiledMigrationSpec> {
  return {
    async getMigrations(): Promise<CompiledMigrationSpec[]> {
      const entries = await fs.readdir(migrationsDir)

      return entries
        .filter((file) => file.endsWith('.js'))
        .sort()
        .map((file) => ({
          file,
          logicalName: `${file.slice(0, -3)}.ts`,
        }))
    },

    getMigrationName(migration: CompiledMigrationSpec): string {
      return migration.logicalName
    },

    async getMigration(
      migration: CompiledMigrationSpec,
    ): Promise<Knex.Migration> {
      const fullPath = path.join(migrationsDir, migration.file)
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const loaded = require(fullPath) as Knex.Migration & {
        default?: Knex.Migration
      }

      if (typeof loaded.up === 'function') {
        return loaded
      }

      if (loaded.default && typeof loaded.default.up === 'function') {
        return loaded.default
      }

      throw new Error(
        `Compiled migration "${migration.file}" does not export an up() function.`,
      )
    },
  }
}

export async function runProductionMigrations(
  migrationsDir = path.resolve(__dirname, 'migrations'),
): Promise<{ batchNo: number; applied: string[] }> {
  const migrationSource = createCompiledMigrationSource(migrationsDir)
  const [batchNo, applied] = await knex.migrate.latest({ migrationSource })

  return { batchNo, applied }
}

async function main() {
  try {
    const { batchNo, applied } = await runProductionMigrations()

    if (applied.length === 0) {
      console.log('Already up to date')
    } else {
      console.log(`Batch ${batchNo} run: ${applied.length} migrations`)
      for (const name of applied) {
        console.log(name)
      }
    }
  } finally {
    await knex.destroy()
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error('Migration failed:', error)
    process.exitCode = 1
  })
}
