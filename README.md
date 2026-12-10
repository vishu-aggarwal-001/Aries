# Aries

An AI operations crew for any business. Owners describe the goal, connect the apps the business runs on,
and a team of Claude agents (CEO, operations, support, marketing, merchandising…) does the work:
ships orders, answers customers, updates listings, writes plans and reports. Anything that spends money,
messages a customer or changes the store follows the owner's rules (do it / ask me / never, with $ limits).

Inspired by the open-source Paperclip project (MIT, github.com/paperclipai/paperclip).

## What's in here

| Folder | What it is |
|---|---|
| `server/` | Node + TypeScript API, the 24/7 agent engine, connectors, billing. Postgres (or embedded Postgres for dev). |
| `web/` | React web app, mobile-first. Served by the server. Installable as a PWA with a share target. |
| `android/` | Android app: native shell around the web app with "Send to Aries" in the share sheet. |

## Run it locally (no keys needed)

```bash
cd web && npm install && npx vite build
cd ../server && npm install && npm run demo
# open http://localhost:8787  — sign in with demo@aries.app / demo-password
```
The demo simulates a Shopify store, Shippo and email, and scripts the agents, so you can click through everything.

For real use: copy `.env.example` to `.env`, fill it in, then `npm start` (or `docker compose up`).

## Deploy

- **Render (one click):** New → Blueprint → pick this repo. `render.yaml` creates the app and Postgres and
  generates `JWT_SECRET` and `SECRET_KEY`; you fill in `ANTHROPIC_API_KEY`, `PUBLIC_URL` and the Stripe/Shopify keys.
- **Anywhere with Docker:** `docker compose up` (see `docker-compose.yml`), or build the `Dockerfile`.
- Signed-out visitors to `/` see the landing page; `/signup` and `/login` are the forms.

## Tests

```bash
cd server && npm test     # end-to-end: accounts, tenancy, roles, Shopify sync, ship-with-approval, rules, MCP, SSRF, login throttling, cost metering, billing
```

## How it works

- **Businesses** are stored as one JSON document each, changed through pure functions in `server/src/model.ts`
  with optimistic locking. Connection credentials live in a separate table, AES-256-GCM encrypted, and never reach clients or agents.
- **Agents** wake on a schedule or when something happens (new order, comment, approval, subtask done). Each
  check-in is a Claude tool-use loop (`server/src/engine/engine.ts`) with internal tools (tasks, documents, orders,
  hiring) plus every tool of every connected app.
- **The gate** (`server/src/connectors/index.ts`) sits between agents and the outside world. Read-only tools run
  immediately; writes are recorded in the ledger and either run (auto, under the $ limit), wait in the owner's
  inbox, or are blocked.
- **Connectors**: Shopify (OAuth or token), WooCommerce, Stripe, Shippo, email (Resend), Zapier/Make webhooks,
  any MCP server, any REST API. Add one by implementing `ConnectorDef` in `server/src/connectors/`.
- **People**: the owner controls rules, money, connections, the crew, billing and exports. Invited members can see
  everything and work on tasks, orders, reviews and questions, but can't change rules or approve spending.
- **Safety**: customer-supplied URLs (webhooks, MCP, REST) can never reach private or cloud-metadata addresses,
  checked both before the request and again when connecting. Logins are throttled. In production the server
  refuses to start without real `JWT_SECRET` and `SECRET_KEY` values.
- **Billing**: plans in `server/src/plans.ts` (price and monthly AI allowance), Stripe Checkout + webhook,
  per-business usage metering with a hard stop.

## Scaling

One process (`ARIES_ROLE=all`) is fine to start. With more customers, run two kinds of process against the same Postgres:

- `ARIES_ROLE=web`: the API and web app. Stateless; add more behind a load balancer as traffic grows.
- `ARIES_ROLE=worker`: runs the agents. Add more as the crews grow. A lease in Postgres makes sure no two
  workers run the same agent at once, and check-ins left behind by a crashed worker are marked interrupted.

Check-in step logs live in their own `run_events` table (kept 30 days), so a running agent appends rows instead
of rewriting the business document every turn. Deploys send SIGTERM; running check-ins get `SHUTDOWN_GRACE_MS`
to finish. `/api/health` checks the database too, so point uptime monitors and load balancers at it.

Still to do at much larger scale: move tasks, comments and orders out of the per-business JSON document into
their own tables, and switch live updates from polling to Postgres `LISTEN/NOTIFY` when using split processes.

## Android

```bash
cd android && ./gradlew assembleRelease -PariesUrl=https://app.yourdomain.com
```
Without `-PariesUrl` the app asks for a server address on first launch (handy for testing).

## AI skill library

Skill files that teach any AI (Claude, ChatGPT, Gemini, Grok, Perplexity, Mistral, Copilot, Cursor, Codex and more) how to run, use, build and release Aries: see [`ai-skills/`](ai-skills/README.md).
