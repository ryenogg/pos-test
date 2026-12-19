# Staging acceptance and release gate

Status: **not yet accepted for deployment**. This checklist is for a disposable staging instance only. Do not point it at the live shop database, browser profile, or POS URL.

## Preconditions

- [ ] Staging host and URL are explicitly identified.
- [ ] Staging uses a separate SQLite database path and separate browser profile.
- [ ] Node.js 22 is installed; install dependencies with `npm ci`.
- [ ] `npm audit --audit-level=low` passes.
- [ ] HTTPS is enabled before any non-local network access.
- [ ] Owner setup is performed locally on the staging server.
- [ ] A database backup is created and its restore has been verified.
- [ ] No production credentials, customer data, or live database files are copied to staging.

## Functional acceptance

Use disposable products and test data. Record the expected and actual result for each item.

- [ ] Create a measured product (for example, flour in kg) with batch quantity and cost.
- [ ] Confirm ¼, ½, ¾ and 1 quantity shortcuts produce the correct measured amount.
- [ ] Add a peso-based quantity and verify the computed quantity and centavo total.
- [ ] Sell a fractional amount; confirm batch and total stock decrease in base units.
- [ ] Sell an alternate unit (for example, a ½ kg pack); confirm it consumes the same stock pool.
- [ ] Retry the same checkout request; confirm idempotency prevents a duplicate sale or deduction.
- [ ] Attempt to sell more than remaining stock; confirm rejection and no stock change.
- [ ] Refund part of a measured sale; confirm exact cumulative centavo rounding and correct restock.
- [ ] Attempt to refund more than the remaining refundable quantity; confirm rejection and no stock change.
- [ ] Verify receipts, stock history, low-stock alerts, sales totals, cost and profit reports display the configured unit and correct totals.
- [ ] Verify piece-based products retain their existing quick-add and checkout behavior.
- [ ] Verify product dimension changes are blocked after stock or sales history exists.

## Data and operational acceptance

- [ ] Confirm the database is stored outside the public web root and is not tracked by Git.
- [ ] Confirm owner-only endpoints reject unauthenticated and non-owner requests.
- [ ] Confirm server restart preserves staging data.
- [ ] Restore the verified backup to a fresh disposable database and compare product, batch, sales and refund records.
- [ ] Confirm the rollback procedure can restore the previous staging build and database backup.
- [ ] Review server logs for failed writes, duplicate requests, stock mismatches and unhandled errors.

## Known integration boundary

The current backend documentation states that sales, expenses, refunds, cashiers, shifts and other records are not automatically synchronized with SQLite. Product synchronization alone is not a complete POS data-sync solution. Do not treat passing the isolated backend smoke test as proof that all browser-side shop workflows are safely persisted or synchronized.

## Release decision

Deployment is blocked until every applicable staging check is recorded as passed and the owner explicitly approves a separate production rollout. Keep the existing live POS, live database and live browser storage untouched until that approval.