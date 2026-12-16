# Warehouse Material Flow Engine

Backend service for recording warehouse Receive, Move, and Pick transactions without negative stock, duplicate effects, or mixed batches in a bin. It uses Node.js, Express, and a locally installed PostgreSQL database. Docker is not required.

## Current status

Implemented in this step:

- Express server with JSON parsing and JSON error responses
- PostgreSQL connection pool and startup connection check
- Database schema with constraints, indexes, append-only ledger protection, and seed bins
- `GET /health` health check that verifies the database connection
- Local environment configuration through `.env`

Not implemented yet:

- `POST /inventory/receive`, `/pick`, and `/move`
- `GET /inventory/{bin}` and `GET /transactions/{bin}`
- `GET /stream/inventory`
- Concurrency and idempotency tests for inventory operations

## Prerequisites

- Node.js 20 or newer (developed with Node.js 24)
- npm
- A running, locally installed PostgreSQL server (developed with PostgreSQL 18)
- `psql` available on `PATH` for the database creation command below

No Docker or Docker Compose is used.

## Project structure

```text
.
|-- db/
|   `-- schema.sql          Tables, constraints, indexes, triggers, seed bins
|-- scripts/
|   `-- db-setup.js         Applies schema.sql in a transaction
|-- src/
|   |-- app.js              Express app, middleware, route wiring
|   |-- config.js           Loads .env and validates environment variables
|   |-- db.js               PostgreSQL pool and connection helpers
|   |-- server.js           Startup, database check, HTTP listener, shutdown
|   `-- routes/
|       `-- health.js       GET /health
|-- .env.example            Local environment template
|-- package.json
`-- README.md
```

## Run locally without Docker

### 1. Install dependencies

```powershell
npm install
```

### 2. Make sure PostgreSQL is running

Your local PostgreSQL service must accept connections on `localhost:5432` (or the host and port you configure). Check the Windows service if needed:

```powershell
Get-Service postgresql*
```

Create an empty database for the application. The database must exist before running the setup script:

```powershell
psql -h localhost -p 5432 -U postgres -c "CREATE DATABASE warehouse;"
```

If `warehouse` already exists, skip this command. You may use a different database name or role as long as it matches `.env`.

### 3. Configure the environment

```powershell
Copy-Item .env.example .env
```

Edit `.env` and set your local PostgreSQL username and password:

```dotenv
PORT=3000
NODE_ENV=development
PGHOST=localhost
PGPORT=5432
PGDATABASE=warehouse
PGUSER=postgres
PGPASSWORD=your_local_postgres_password
```

`.env` is ignored by Git. Do not commit real credentials. Environment variables already set in the shell take precedence over values in `.env`.

### 4. Create the tables and seed bins

```powershell
npm run db:setup
```

This runs `db/schema.sql` inside a transaction. It is safe to run again: existing tables, constraints, triggers, and seed rows are preserved. It creates the tables below and seeds bins `A-12` and `B-05` with empty stock rows.

The script connects to the existing database; it does not create the database itself.

### 5. Start the API

```powershell
npm start
```

For automatic restarts during development, use `npm run dev`. Expected startup output:

```text
Connected to PostgreSQL at localhost:5432/warehouse
Warehouse API listening on http://localhost:3000
```

If PostgreSQL is unreachable at startup, the server exits with a clear error instead of listening with a broken database connection.

### 6. Test the health check

In another terminal:

```powershell
Invoke-RestMethod http://localhost:3000/health
```

Or with curl:

```bash
curl http://localhost:3000/health
```

Expected response (`200 OK`):

```json
{
  "status": "ok",
  "database": "connected",
  "timestamp": "2026-12-16T08:53:19.981Z"
}
```

`GET /health` executes `SELECT 1`. If PostgreSQL becomes unavailable, it returns `503 Service Unavailable` with `"status": "unavailable"` and `"database": "disconnected"`.

## Available endpoints

| Method | Path | Description |
|---|---|---|
| `GET` | `/health` | Checks the API process and PostgreSQL connection |

Unknown routes return `404` with a JSON error. Malformed JSON returns `400`.

## Database tables

- **`bins`** — bin ID and Plant/Warehouse/Zone metadata.
- **`bin_stock`** — current quantity, Product + Batch identity, and version for every bin. A stock row exists even for empty bins. Constraints prevent negative quantity and inconsistent batch identity.
- **`idempotency`** — transaction ID, request fingerprint, and stored final response for duplicate-request handling.
- **`ledger_entries`** — append-only transaction history with indexes for bin lookups and the live stream. A trigger blocks updates, deletes, and truncation.

See `DESIGN.md` for the full design and `ASSUMPTIONS.md` for interpretation choices.

## Scripts

| Command | Purpose |
|---|---|
| `npm start` | Start the API server |
| `npm run dev` | Start with Node's file-watch mode |
| `npm run db:setup` | Create/verify the schema and seed bins |
