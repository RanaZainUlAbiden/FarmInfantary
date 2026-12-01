# server/: Node and Fastify API

## Layout

```
src/server.js   start-up: two attested database logins, sign-in, routes
src/core/       /api/company: all business actions. SECURITY CRITICAL
src/auth/       Argon2id passwords, cookie sessions, login limits
src/admin/      platform admin and staff accounts
src/routes/     owner data export
src/db/         runtime-role check, type parsers, SQL text scanner for migrations
test/           unit tests (npm test)
```

There is **no SQL endpoint**. Do not add one.

## Writing an action

Add it in a `register...Routes` module under `src/core/` and use the helpers from
`core/routes.js`:

- `scope` checks origin, session, role and request limits.
- `need` / `needAny` check permissions (`core/permissions.js`).
- `read` runs one read-only snapshot. `write` takes the business lock and checks
  the sign-in and permissions again just before commit.
- `fields` rejects unknown input fields. Use the other validators in `values.js`.
- Failures are `fail(status, message)`. Never send database error text.
- Write history for every change. A response for a farm login carries no cost,
  price or amount.

Money documents go through `ledger.js`. A new permission also needs a label in
`src/app/company/access.component.ts`. A new table needs a migration with
row-level security and an entry in `CORE_GRANTS`.

## Database logins

`DATABASE_URL` is the private auth login. `RUNTIME_DATABASE_URL` is the
restricted login for business records. The server never falls back from one to
the other. See `docs/AUTHENTICATION.md` and `docs/TENANT_ISOLATION.md`.
