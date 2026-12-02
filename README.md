# FarmInfantary

A web app for a poultry business with broiler and layer farms. **Farms record
work. Distribution records all the money.**

This is version 2.0, being built in phases. It is not released. The earlier web
conversion of the Talha Farm desktop app, where the browser sent SQL, has been
removed; it is in Git history up to commit `750b8fd`.

| Read | For |
|------|-----|
| [Product brief](docs/web-app-brief.md) | What the app must do |
| [Decisions and plan](docs/V2_DECISIONS.md) | Phases, assumptions, open questions |
| [Backups](docs/BACKUP.md) | Back up the live database and test it |
| [Go-live checklist](docs/V2_GO_LIVE.md) | Steps for the live switch, and the way back |
| [Phase 7 notes](docs/V2_PHASE7.md) | The latest work, security check and what is not done |
| [Phase 6 notes](docs/V2_PHASE6.md) | Reports, ushr and printing |
| [Phase 5 notes](docs/V2_PHASE5.md) | Removal of the old system |
| [Authentication](docs/AUTHENTICATION.md), [tenant isolation](docs/TENANT_ISOLATION.md) | Sign-in and keeping businesses apart |
| [Railway runbook](docs/RAILWAY.md) | Deployment and backups |

Angular app, Node and Fastify API, PostgreSQL with row-level security.

## Layout

```
src/              Angular app
server/           API: typed actions only
db/migrations/    numbered, forward-only
scripts/verify/   PostgreSQL and browser-code tests
scripts/ops/      backup and restore
docs/             brief, decisions, phase notes, runbooks
Talha Farm/       the old desktop app, reference only; do not edit
```

## Getting started

```bash
npm install
npm --prefix server install
```

For a local trial with made-up data, create a PostgreSQL database named
`farminfantary_v2_test`, copy `.env.example` to `.env`, point it at your local
server, then run these in two terminals:

```bash
node scripts/v2-trial-server.mjs
npm start
```

Open http://localhost:4200. [Phase 3 notes](docs/V2_PHASE3.md) explain the trial
sign-in. For other setups see [database migrations](db/migrations/README.md).
Never commit `.env`.

## Tests

```bash
npm run verify
npm --prefix server test
npm run build
```

The database tests need `DATABASE_URL` pointing at a disposable local database.
Never use a real one.

## Licence

Proprietary. DevInfantary.
