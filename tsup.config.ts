import fs from 'node:fs'
import path from 'node:path'
import { defineConfig } from 'tsup'

const migrationsDir = path.resolve(__dirname, 'db/migrations')
const migrationEntries = Object.fromEntries(
  fs
    .readdirSync(migrationsDir)
    .filter((file) => file.endsWith('.ts'))
    .sort()
    .map((file) => [
      `migrations/${file.slice(0, -3)}`,
      path.join('db/migrations', file),
    ]),
)

export default defineConfig({
  entry: {
    server: 'src/server.ts',
    migrate: 'src/migrate.ts',
    ...migrationEntries,
  },
  outDir: 'build',
  format: ['cjs'],
  platform: 'node',
  target: 'es2020',
  clean: true,
  splitting: false,
})
