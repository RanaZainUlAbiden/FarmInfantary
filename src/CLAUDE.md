# src/: Angular app

```
app/company/    the business screens: farm work, accounts, money, stock, sales,
                other money, staff access
app/admin/      platform admin console
app/auth/       sign-in and access screens
app/shared/     sign-in service and interceptor, guards, Urdu, FCR rules
```

- Screens call typed actions through `company-api.ts`. They never send SQL.
- A screen extends `CompanyScreen`: `run()` handles busy state and messages, and
  `can()` hides what the user may not do. The server still checks every action.
- Every new on-screen phrase needs Urdu in `shared/i18n/urdu.dictionary.ts`.
  English and Urdu use the same layout direction.
- Dates come from the server's Pakistan date (`today`), not the browser's.
- Screens must work on phones. Printing uses `company-print.ts`.
- `shared/utils/fcr.util.ts` is the reference the farm test compares the server
  against.
