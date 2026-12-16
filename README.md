# API de Transações (Node.js + Fastify + Knex)

API HTTP para registro e consulta de transações financeiras de crédito e débito, com valores monetários exatos em centavos inteiros, sessões anônimas verificadas no servidor e suporte consistente a SQLite (`better-sqlite3`) e PostgreSQL.

## Requisitos

- Node.js **24 LTS** (definido em `.nvmrc` e `engines.node`)
- npm
- Docker (opcional, para PostgreSQL local)

## Configuração a partir de um clone limpo

```bash
nvm use # opcional, usa Node 24 conforme .nvmrc
npm ci
cp .env.example .env
```

### Banco de dados

- **SQLite (padrão em `.env.example`)**:
  ```dotenv
  DATABASE_CLIENT=sqlite
  DATABASE_URL=./db/app.db
  ```
  Internamente o projeto mapeia `DATABASE_CLIENT=sqlite` para o adaptador `better-sqlite3` do Knex.

- **PostgreSQL**:
  ```dotenv
  DATABASE_CLIENT=pg
  DATABASE_URL=postgresql://usuario:senha@localhost:5432/transactions
  ```

## Execução

### Desenvolvimento local

```bash
npm run knex -- migrate:latest
npm run dev
```

### Build e execução em produção (artefato)

O build gera apenas os arquivos necessários em `build/` (`build/server.js`, `build/migrate.js` e `build/migrations/*.js`), sem depender de TypeScript, `tsx`, `tsup` ou fontes `.ts` em runtime:

```bash
npm run build
```

Em um ambiente somente com dependências de produção (`build/`, `package.json` e `package-lock.json`), a pasta `./db` não existe inicialmente. Defina as variáveis de ambiente de produção e garanta que o diretório pai do arquivo SQLite exista antes de migrar (por exemplo, `mkdir -p db` ao usar `./db/app.db`):

```bash
npm ci --omit=dev
mkdir -p db
NODE_ENV=production PORT=3333 DATABASE_CLIENT=sqlite DATABASE_URL=./db/app.db npm run migrate
NODE_ENV=production PORT=3333 DATABASE_CLIENT=sqlite DATABASE_URL=./db/app.db npm start
```

- `npm run migrate` executa `node build/migrate.js`, aplica migrações pendentes de forma idempotente e preserva os nomes lógicos `.ts` em `knex_migrations`.
- `npm start` executa `node build/server.js` e **não** aplica migrações implicitamente ao subir a API.
- Com `NODE_ENV=production`, o cookie `sessionId` é emitido com a flag `Secure`, exigindo **HTTPS** em produção (diretamente ou atrás de proxy reverso com TLS). Para testar o artefato localmente via HTTP simples sem HTTPS, execute com `NODE_ENV=development`.

## Qualidade e testes

```bash
npm run lint       # ESLint sem --fix
npm run typecheck  # tsc --noEmit
npm run build      # gera artefato em build/
npm test           # suíte completa em arquivo SQLite temporário descartável
```

- `npm test` é não interativo, cria um arquivo SQLite temporário isolado (removido ao final) e ignora `.env`, `.env.test`, `DATABASE_CLIENT` e `DATABASE_URL` da aplicação.
- Para rodar a suíte no PostgreSQL (criando e removendo automaticamente um banco temporário isolado, nunca alterando `public` ou o banco da aplicação — o usuário de `TEST_DATABASE_URL` precisa de permissão `CREATEDB`):

```bash
TEST_DATABASE_URL="postgresql://usuario:senha@127.0.0.1:5432/postgres" npm test
```

## Endpoints e contrato HTTP

| Método | Rota | Descrição | Status |
| --- | --- | --- | --- |
| `POST` | `/transactions` | Cria uma transação (`credit` ou `debit`); abre sessão anônima se não houver cookie | `201`, `400`, `401`, `413` |
| `GET` | `/transactions` | Lista transações da sessão autenticada (`{ transactions }`) | `200`, `401`, `422` |
| `GET` | `/transactions/:id` | Retorna detalhe da transação da sessão (`{ transaction }`) | `200`, `400`, `401`, `404`, `422` |
| `GET` | `/transactions/summary` | Retorna saldo da sessão (`{ summary: { amount } }`, `0` quando vazio) | `200`, `401`, `422` |
| `DELETE` | `/transactions/:id` | Remove transação da sessão (corpo vazio em `204`) | `204`, `400`, `401`, `404` |

### Regras de domínio e segurança

- **Título (`title`)**: string obrigatória com `trim()`, entre **1 e 200 caracteres** após remoção de espaços nas pontas.
- **Valores monetários (`amount`)**:
  - Número JSON estritamente positivo entre **`0.01`** e **`9999999999999.99`** (`±999999999999999` centavos), validado diretamente a partir do token JSON original antes da conversão para `Number` (aceita notações equivalentes exatas como `1.2300` e `1e-2`; rejeita com `400` subcentavos como `1e-3`, `1.005`, `9999999999999.991` e `0.100000000000000001` sem arredondar).
  - Armazenado e somado em centavos inteiros (`amount_cents` interno é omitido das respostas). O sinal é aplicado na criação (`credit` positivo, `debit` negativo).
  - Estouro de faixa em leitura ou resumo retorna `422` (`MONETARY_OVERFLOW`) sem perda silenciosa de precisão.
- **Datas (`created_at`)**: normalizadas para **ISO 8601 UTC** (`YYYY-MM-DDTHH:mm:ss.sssZ`) na listagem e no detalhe em SQLite e PostgreSQL.
- **Sessão e cookie (`sessionId`)**:
  - Sessões novas usam UUID interno (`sessions.id`) separado de um token opaco aleatório de 256 bits; apenas o hash SHA-256 do token é persistido.
  - Expiração alinhada em **7 dias** (`Max-Age=604800` no cookie e `expires_at` no servidor), com `Path=/`, `HttpOnly`, `SameSite=Lax` e `Secure` quando `NODE_ENV=production`.
  - Cookie ausente em rota protegida retorna `401` simples; cookie inválido ou expirado (inclusive em `POST /transactions`) retorna `401` com `Set-Cookie` de remoção (`Max-Age=0`), permitindo que um `POST` seguinte sem cookie abra uma sessão nova.
  - `GET /transactions/:id` e `DELETE /transactions/:id` retornam o mesmo `404` (`{ "error": "Transaction not found" }`) para UUID inexistente ou de outra sessão. `session_id`, token e hash nunca são expostos nas respostas.
- **Compatibilidade com bancos legados**:
  - A migração de centavos (`20261216180000`) preserva registros, IDs, `session_id` (inclusive `NULL`), `created_at` e sinais, abortando explicitamente sem conversão silenciosa caso existam valores fora da faixa ou com mais de 2 casas decimais.
  - A migração de sessões (`20261216190000`) faz backfill de `session_id` UUID válidos já associados a lançamentos com janela de transição de 7 dias, mantém registros históricos sem sessão (`NULL`) intactos e bloqueia rollback se houver transações ligadas a sessões novas de token opaco.

## Demonstração rápida com `curl`

Com a API em execução em `http://127.0.0.1:3333` (em `NODE_ENV=development` para uso via HTTP):

```bash
COOKIE_JAR=$(mktemp)

# 1. Criar primeiro crédito (0.10) e salvar cookie de sessão
curl -i -c "$COOKIE_JAR" -X POST http://127.0.0.1:3333/transactions \
  -H 'Content-Type: application/json' \
  -d '{"title":"Crédito 1","amount":0.10,"type":"credit"}'

# 2. Criar segundo crédito (0.20) reutilizando a sessão
curl -i -b "$COOKIE_JAR" -X POST http://127.0.0.1:3333/transactions \
  -H 'Content-Type: application/json' \
  -d '{"title":"Crédito 2","amount":0.20,"type":"credit"}'

# 3. Criar débito (0.05) na mesma sessão
curl -i -b "$COOKIE_JAR" -X POST http://127.0.0.1:3333/transactions \
  -H 'Content-Type: application/json' \
  -d '{"title":"Débito 1","amount":0.05,"type":"debit"}'

# 4. Listar extrato da sessão
curl -s -b "$COOKIE_JAR" http://127.0.0.1:3333/transactions

# 5. Consultar saldo exato (0.10 + 0.20 - 0.05 = 0.25)
curl -s -b "$COOKIE_JAR" http://127.0.0.1:3333/transactions/summary

# Limpar arquivo temporário de cookies
rm -f "$COOKIE_JAR"
```
