# @jantstack/adonis-audit

Audit trail engine for **AdonisJS 7 + Lucid**: one transactional store, N best-effort sinks, a Lucid
CRUD mixin, polymorphic actors and entities, and a safe-by-default snapshot where **what you hide
from your API never reaches the trail**.

```bash
npm i @jantstack/adonis-audit
node ace configure @jantstack/adonis-audit
node ace migration:run
```

---

## The idea in one line

**auditable ⊆ serializable.** A field marked `@column({ serializeAs: null })` — Lucid's equivalent of
Eloquent's `$hidden` — stays out of your API *and* out of the audit log. One declaration, made where
you were already thinking about what is sensitive, with two effects.

That sounds like a detail and isn't. The naive audit mixin reads `model.$attributes`, which is the
copy headed **towards the database** — one layer below where `serializeAs` acts. The result is a model
protected in its JSON and unprotected in its trail, which is exactly where the data lives longest and
where the most people can read it. And the worst case isn't creating, it's **updating**: a password
change records both the old hash and the new one, permanently, surviving even the deletion of the
account.

This package applies the same boundary to both paths, and adds a second net by field name
(`password`, `*_token`, `*_secret`, `*_hash`…) that applies **even on top of an explicit `toLog()`** —
because the realistic failure isn't forgetting `toLog()`, it's adding a `refresh_token` column six
months later and not remembering.

That second net **walks deep**, and this matters more than it appears: the real hole isn't in the first
layer. A `json` column named `settings` is legitimately serializable — the field itself isn't a secret,
so nobody marks it `serializeAs: null` — and its name matches no rule. Without walking, a
`settings.api_key` slips through **both** nets.

The walk has three ceilings — depth 12, cycles, and a 10,000-node budget — and all three **fail
closed**: whatever cannot be inspected is replaced by `[audit: not inspected]` rather than emitted
as-is. Giving up by returning the value would mean failing open exactly where someone would hide
something, and the marker records the truncation instead of silently dropping it.

What it does **not** cover, stated plainly: redaction is by *field name*. A secret interpolated into
free text — an event's `description`, a transition's `describe()` — passes through untouched. You
write those fields; treat them as public output.

---

## Architecture: one store + N sinks

These are not interchangeable drivers. Auditing is an *append-only* stream and in practice you want
several destinations at once: the table to query, a SIEM for compliance, stdout for the collector.

```
audit.log(...)
   ├─→ store   exactly one · the queryable one · honours your transaction
   └─→ sinks[] zero or more · best-effort · never receive a trx
```

The two levels have **different criticality, and that is the whole architecture**:

| | on failure |
|---|---|
| **store** | the error **propagates**. Inside a transaction it rolls the business back with it: an operation whose trail could not be written should not be taken as done. |
| **sink** | logged, and life goes on. A downed log collector must not take down a login. |

Blurring the two levels is how trails get lost without anyone noticing.

### Two asymmetries made explicit in the contract

**Transactionality.** `AuditStore.supportsTransactions` is part of the contract. Handing a `trx` to a
store that doesn't support it **throws** instead of silently discarding it — returning an "ok" without
delivering the atomicity that was asked for is the most damaging way to fail at auditing, because the
trail *appears* to exist. `audit.log()` checks this **first** — before `resolveActor()`, before the
actor's morph and before the label — so nothing is queried for an event that cannot be written.

The transaction reaches the store and, if your `resolveActorLabel` asks for it, the actor-label lookup
(`ctx.read`, see [below](#reading-the-actors-name-inside-the-events-transaction)). Sinks never see it.

**Reading.** Every store can *append*; not every store can *query*. That's why `AuditReader` is a
separate, optional capability, and the provider warns **at boot** if your store cannot read — not on
the first request to your history endpoint.

---

## Usage

### The mixin

```ts
import { compose } from '@adonisjs/core/helpers'
import { auditable } from '@jantstack/adonis-audit'

export default class Invoice extends compose(BaseModel, auditable({ eventPrefix: 'invoice' })) {
  @column() declare total: number

  // Not in the API ⇒ not in the trail. No further ceremony.
  @column({ serializeAs: null }) declare internalMargin: number
}
```

Emits `invoice.created`, `invoice.updated` (only the fields that changed) and `invoice.deleted`. If
the model is inside a transaction, the trail takes part in it — and so does the actor-label lookup, if
your `resolveActorLabel` reads through `ctx.read`.

**Transitions**, so you don't end up with anonymous diffs:

```ts
auditable({
  eventPrefix: 'invoice',
  transitions: [{
    when: (m) => m.$original.status === 'draft' && m.status === 'issued',
    event: 'invoice.issued',
  }],
})
```

### Manual events

```ts
import audit from '@jantstack/adonis-audit/services/main'

await audit.log('org.archived', organization, {
  previous: { archived: false },
  trx,                       // takes part in your transaction (and `ctx.read` reads through it)
})

// An explicit `actor: null` ≠ omitting it. A failed login has no actor, and that IS the data.
await audit.log('auth.login_failed', null, { actor: null, description: email })
```

### `config/audit.ts`

```ts
import { AuditContext, defineAuditConfig, DatabaseAuditStore } from '@jantstack/adonis-audit'

export default defineAuditConfig({
  store: new DatabaseAuditStore(),
  sinks: [new StdoutAuditSink()],
  redact: ['salaryBand', /^internal_/],

  resolveActor: () => {
    const ctx: any = AuditContext.current()?.ctx
    if (!ctx) return null                    // jobs, ace commands, seeders
    const user = ctx.auth?.user
    if (!user) return null
    const guard = ctx.auth?.authenticatedViaGuard
    return { type: guard === 'admins' ? 'admins' : 'users', uuid: user.uuid }
  },

  // The actor's readable name, FROZEN in the `name` column at the time of the event.
  resolveActorLabel: (actor, ctx) =>
    ctx
      .read((client) => User.find('uuid' in actor ? actor.uuid : actor.getModelId(), client ? { client } : undefined))
      .then((user) => user?.fullName ?? null),
})
```

`resolveActor` is yours to supply because the guards are yours: the package has no idea whether you
have `users`, `admins`, `integrations` or something else entirely.

Use `AuditContext.current()` and **not** AdonisJS's `HttpContext.get()`. The latter depends on
`useAsyncLocalStorage`, which ships disabled — and without it, it returns `null` with no warning, so
every event would end up with no actor and nothing would tell you. The package's own context is
populated by `AuditContextMiddleware`, which `configure` registers in the router stack for you.

`resolveActorLabel` receives the actor (the light `{ type, uuid }` ref or the full model) and, since
1.1.0, a second argument `ctx`. A resolver written for 1.0.0, with a single argument, keeps working
unchanged. If it throws, the label is `null`: a nice name is not worth losing the event.

### Reading the actor's name inside the event's transaction

When an event is logged inside a transaction, a resolver that reads through the **pool** holds one
connection (the transaction's) and asks for another. With as many concurrent operations as pool
connections, they wait on each other until the acquire timeout — and since label errors are swallowed,
all you see is slow requests and `null` names.

`ctx.read(fn)` runs `fn` with the event's transaction client, or with `undefined` when the event has no
transaction (then no extra SQL runs at all). Pass it on as `{ client }`, as in the example above. With a
transaction:

- `fn` runs inside a savepoint of its own (a raw `SAVEPOINT audit_lbl_<n>_<random>`; not a Lucid nested
  transaction, which would wait for any nested transaction of yours that is still open). The savepoint
  statements go straight to knex's transaction client: they are emitted on knex's `query` event, but they
  do **not** show up in Lucid's `db:query` event nor in its `debug` output.
- If `fn` throws, the package goes back to that savepoint, the label is `null`, and **your transaction
  stays healthy** — on every engine. This matters on PostgreSQL, where one failed query otherwise aborts
  the whole transaction (`25P02`), audit row and later writes included.
- If a query inside `fn` fails but `fn` catches it and returns, it depends on the engine. On PostgreSQL
  the savepoint is aborted anyway, so the package still goes back to it and the label is `null`. On SQLite
  and MySQL a failed query aborts nothing: the savepoint is released and the label is whatever your
  resolver returned.
- `read` is for **reading**. Anything `fn` writes is undone if `fn` fails (that is what going back to the
  savepoint means).
- The connection is handed out in turns: each `read` holds it while its savepoint is open. An audit row
  written with the transaction (through `audit.log()`, `activity()` or `write()`) waits for its turn
  **only while a `read` is pending on that connection**, and only for the store's write: the turn is
  released before the sinks run, so a sink that logs with the same transaction doesn't wait for itself.
  Your resolver's own code never holds the turn. Measured: two events in a `Promise.all` don't cross
  their savepoints; a `read` inside a `read`, an `audit.log()` from inside the resolver, and a label cache
  shared between events (memoized `ctx.read` promises, awaited from the resolver) don't deadlock.
- What still blocks: **don't await, inside `fn`, anything that depends on another event** (for instance a
  shared cache entry whose `read` another event started). Your `read` holds the turn, the other one waits
  for it, and yours waits for the other one: a deadlock. Likewise, a `fn` that never finishes keeps its
  own `audit.log()` pending and blocks every other `read`, and every audit row written, on that
  transaction and its nested ones, for as long as that transaction lives. Turns belong to the
  transaction, not to the pooled connection: once you commit or roll it back, another transaction that
  gets the same connection is not affected.
- An audit write **with the transaction, inside `fn`** — `audit.log()`, `audit.activity()…log()` or
  `audit.write()` — is SQL that is not your read's own, written inside its savepoint. If `fn` then
  succeeds, both rows are kept (the savepoint is left open and dies at `COMMIT`, as below). If `fn` then
  fails, going back to the savepoint undoes that inner row, so the outer `audit.log()` **throws**
  `InterleavedActorLabelError`. Better: write outside `fn`.
- `audit.log()` waits for every `read` the resolver started before writing the row, even one it didn't
  `await`. A `read` started after that is rejected without running any SQL.
- If the savepoint cannot be opened, or cannot be rolled back to, the transaction is no longer
  trustworthy: `audit.log()` **throws** that error, even if your resolver swallowed it.

A resolver that never calls `ctx.read` opens no savepoint and adds no round trip. Its row only waits if
**another** event's `read` is pending on the same transaction (until that savepoint closes); with no
`read` pending, nothing waits, as in 1.0.0.

**Don't mix `ctx.read` with concurrent work of your own on the same transaction.** `RELEASE` and
`ROLLBACK TO` act on everything run on the connection after the savepoint, whoever ran it. The package
watches the connection while the savepoint is open and, if it sees SQL that didn't come from the same
resolver (yours, another event's, or an `audit.log()` inside `fn`):

- **when the read succeeds**, it does **not** release the savepoint (it dies at `COMMIT`), so a sibling
  nested transaction of yours keeps its own savepoint and its data. It first probes the savepoint with a
  `SELECT 1`: on PostgreSQL a failure your resolver swallowed inside `fn` leaves it aborted, and the
  probe turns that into the case below instead of a `COMMIT` that silently rolls back;
- **when the read fails**, going back to the savepoint also undoes what you ran in between, so
  `audit.log()` **throws** `InterleavedActorLabelError` (`E_AUDIT_LABEL_INTERLEAVED`, the read's error in
  `cause`). Roll the transaction back; never carry on as if nothing happened.

One gap the watch can't see: SQL **from your own resolver**, outside `fn`, running concurrently with one
of its own `read`s, counts as the read's own. If that `read` fails, going back to its savepoint may undo
that SQL too, and the label is just `null`. Don't write from the resolver; if you must, not while one of
its `read`s is in flight.

---

## Writing your own store

Implement `AuditStore` and, if it can query, `AuditReader` too. Then **judge it with the same judge**
as the ones that ship with the package:

```ts
import { runAuditStoreContract } from '@jantstack/adonis-audit/testing'

test.group('my ClickHouse store', () => {
  runAuditStoreContract({
    test,
    makeStore: () => new ClickHouseAuditStore(),
    reset: async () => { /* ... */ },
  })
})
```

The suite is deliberately asymmetric: the read cases skip themselves if your store doesn't implement
`AuditReader`, and that skip is announced — "didn't fail" must not be mistaken for "complies".

Included: `DatabaseAuditStore` (transactional and queryable) and `NullAuditStore`. The second is not
filler: the contract suite passing against it is what proves the contract is real, and not the
database implementation wearing a different name.

---

## The trail is append-only

`ActivityLog` rejects `save()` and `delete()` on an existing row: an audit trail you can rewrite
proves nothing.

That is **resistance inside the application, not a guarantee**. The query builder doesn't fire model
hooks, so `ActivityLog.query().delete()` still works — deliberately, since that's how you purge and
how the tests clean up. The real guarantee is set in the database:

```sql
REVOKE UPDATE, DELETE ON activity_logs FROM my_application_role;
```

If you need to void an event, record a new one that compensates for it. That is the correct move in an
append-only ledger, and it leaves a record of the voiding too.

## Compatibility

Node ≥ 20.6 · AdonisJS ^7 · Lucid ^22 · PostgreSQL, MySQL and SQLite.

The `current`/`previous` columns are serialized by hand because the engines disagree: Postgres returns
`json` already parsed, SQLite and MySQL return the string. Without that the package would "work" on
Postgres and hand you strings on the other two.

## License

MIT
