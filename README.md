# [dfg.rocks](https://dfg.rocks)

A studio website and student portal for independent music teachers: lessons, family billing through Stripe, assignments, courses, and sheet music and drum tabs that students can play in the browser.

## Made-up data

To fill an empty, migrated database with a pretend studio (households, lessons, courses, sheet music and billing in every state):

```bash
bun run db:reset   # erases the database
bun run db:seed
```

Log in as `admin@example.com`, `teacher@example.com`, `parent_1@example.com` or `adult_1@example.com` with the password `seed-password`.

- `SEED_SCALE` (1 to 100, default 1) multiplies the households.
- `SEED` picks the data. Dates are placed around today.
- `SEED_PASSWORD` sets every account's password.

The command refuses a database that already has accounts.

## License

[AGPL-3.0](LICENSE). You may run, change and host it yourself; a changed version that you host for others must share its source. A hosted, set-up-for-you version is offered as a paid service.
