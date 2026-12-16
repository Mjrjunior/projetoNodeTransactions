import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import pg from 'pg'

const { Client } = pg

function quotePgIdentifier(identifier) {
  return `"${identifier.replace(/"/g, '""')}"`
}

async function runWithPostgres(baseUrl, extraArgs) {
  const parsed = new URL(baseUrl)
  const ephemeralDbName = `tx_test_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`
  const adminClient = new Client({ connectionString: baseUrl })

  await adminClient.connect()
  try {
    await adminClient.query(
      `CREATE DATABASE ${quotePgIdentifier(ephemeralDbName)}`,
    )
  } catch (error) {
    await adminClient.end()
    throw new Error(
      `Failed to create isolated PostgreSQL test database "${ephemeralDbName}". Ensure TEST_DATABASE_URL user has CREATEDB permission (tests never run against public/app databases): ${
        error instanceof Error ? error.message : String(error)
      }`,
    )
  }

  const isolatedUrl = new URL(parsed.toString())
  isolatedUrl.pathname = `/${ephemeralDbName}`

  const env = {
    ...process.env,
    NODE_ENV: 'test',
    SKIP_DOTENV: 'true',
    TEST_DB_ISOLATED: 'true',
    DATABASE_CLIENT: 'pg',
    DATABASE_URL: isolatedUrl.toString(),
  }

  let exitCode = 1
  try {
    const result = spawnSync(
      process.execPath,
      [path.resolve('node_modules/vitest/vitest.mjs'), 'run', ...extraArgs],
      {
        stdio: 'inherit',
        env,
      },
    )
    exitCode = result.status ?? 1
  } finally {
    try {
      await adminClient.query(
        `DROP DATABASE IF EXISTS ${quotePgIdentifier(ephemeralDbName)} WITH (FORCE)`,
      )
    } finally {
      await adminClient.end()
    }
  }

  return exitCode
}

function runWithSqlite(extraArgs) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tx-test-sqlite-'))
  const dbPath = path.join(tempDir, 'test.db')

  const env = {
    ...process.env,
    NODE_ENV: 'test',
    SKIP_DOTENV: 'true',
    TEST_DB_ISOLATED: 'true',
    DATABASE_CLIENT: 'sqlite',
    DATABASE_URL: dbPath,
  }

  try {
    const result = spawnSync(
      process.execPath,
      [path.resolve('node_modules/vitest/vitest.mjs'), 'run', ...extraArgs],
      {
        stdio: 'inherit',
        env,
      },
    )
    return result.status ?? 1
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

async function main() {
  const extraArgs = process.argv.slice(2)
  const testPostgresUrl = process.env.TEST_DATABASE_URL?.trim()

  const exitCode = testPostgresUrl
    ? await runWithPostgres(testPostgresUrl, extraArgs)
    : runWithSqlite(extraArgs)

  process.exit(exitCode)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
