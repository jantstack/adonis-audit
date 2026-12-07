# Changelog

All notable changes to `@jantstack/adonis-audit` are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project adheres to
[Semantic Versioning](https://semver.org/).

## [1.1.0]

### The problem

When an event is logged inside an open transaction, the package asks your `resolveActorLabel` for the
actor's readable name. Until now that lookup could only go through the **connection pool**, so every
operation held one connection (its transaction's) and asked for a second one. With as many concurrent
operations as pool connections they waited on each other until the acquire timeout. Since label errors
are swallowed, the symptom was slow requests and `null` names in the trail, with no error anywhere.

### Added

- **`resolveActorLabel(actor, ctx)`**: an optional second argument, `ctx: AuditActorLabelContext`, with
  `ctx.read(fn)`. `fn(client)` receives the event's transaction client, or `undefined` when the event
  has no transaction:

  ```ts
  import { defineAuditConfig } from '@jantstack/adonis-audit'
  import User from '#models/user'

  export default defineAuditConfig({
    resolveActorLabel: (actor, ctx) =>
      ctx
        .read((client) => User.find('uuid' in actor ? actor.uuid : actor.getModelId(), client ? { client } : undefined))
        .then((user) => user?.fullName ?? null),
  })
  ```

  With a transaction, `fn` runs inside a raw savepoint with a unique name (`audit_lbl_<n>_<random>`),
  opened only when you call `read`. If `fn` throws, the package rolls back to that savepoint, the label
  is `null`, and your transaction stays healthy on every engine, also on PostgreSQL (where a failed query
  otherwise aborts the whole transaction, `25P02`). If a query fails but `fn` catches it and returns: on
  PostgreSQL the savepoint is aborted anyway, so it is rolled back and the label is `null`; on SQLite and
  MySQL nothing was aborted, the savepoint is released and the resolver's label is kept. `read` is for
  reading: whatever `fn` writes is undone if `fn` fails. Without a transaction, `read` runs
  `fn(undefined)` and no extra SQL at all. `audit.log()` waits for every `read` the resolver started
  (awaited or not) before writing the row, and a `read` started afterwards is rejected without running
  SQL. If the savepoint cannot be opened or rolled back to, `audit.log()` throws that error even if the
  resolver swallowed it. The savepoint statements go through knex's transaction client: they appear on
  knex's `query` event, not on Lucid's `db:query` event nor in its `debug` output.
- **Turns on the connection.** Each `read` holds the transaction's connection while its savepoint is
  open. An audit row written with the transaction (through `log()`, `activity()` or `write()`) waits for
  its turn only while a `read` is pending on that connection, and only for the store's write: the turn is
  released before the sinks run, so a sink that logs with the same transaction doesn't hang (as in
  1.0.0). The resolver's own code never holds the turn. Measured: two events in a `Promise.all` don't
  cross their savepoints; a `read` inside a `read`, an `audit.log()` from inside the resolver, and a
  label cache shared between events (memoized `ctx.read` promises awaited from the resolver) don't
  deadlock. Still blocking: awaiting, **inside `fn`**, something that depends on another event (such as
  a shared cache entry whose `read` another event started) deadlocks; a `fn` that never finishes keeps
  its own `audit.log()` pending and blocks every other `read` and every audit row written on that
  transaction (and its nested ones) while it lives. Turns belong to the root transaction, not to the
  pooled connection: after a commit or rollback, a transaction that reuses the connection is not
  affected.
- **`AuditActorLabelContext`** type, exported from the package root and from
  `@jantstack/adonis-audit/types`.
- **`InterleavedActorLabelError`** (`E_AUDIT_LABEL_INTERLEAVED`, status 500), exported from the package
  root. `audit.log()` throws it when a label read failed while **SQL that did not come from the same
  resolver** ran on the same transaction inside the read's savepoint window — your own concurrent work,
  another event, or an audit write with the transaction (`audit.log()`, `audit.activity()…log()` or
  `audit.write()`) called inside `fn` — so rolling back to the
  savepoint undid that work too. SQL from the same resolver (for instance, an outer `read` querying while
  an inner `read` fails) does not count: the label is just `null`. The read's original error is in
  `cause`. Roll the transaction back.

### Declared residue: don't mix `ctx.read` with concurrent work on the same transaction

`RELEASE x` and `ROLLBACK TO x` act on everything run on the connection after savepoint `x`, whoever
ran it. If you put a sibling write or a nested transaction in a `Promise.all` with an event whose
resolver uses `ctx.read`, on the same transaction — or call `audit.log()` with the transaction inside
`fn` — the package watches the connection while the savepoint is open and:

- **when the read succeeds**, it does not release the savepoint (it dies at `COMMIT`), so your sibling
  nested transaction keeps its own savepoint and its data is committed. Before leaving it open it runs
  a `SELECT 1` inside the savepoint: on PostgreSQL a failure your resolver swallowed inside `fn` leaves
  the subtransaction aborted, and that probe is what turns it into the case below instead of a silent
  `COMMIT` that returns `ROLLBACK`;
- **when the read fails**, rolling back to the savepoint also undoes what you ran in between, so
  `audit.log()` throws `InterleavedActorLabelError` instead of carrying on with a `null` label.

Not covered: SQL from the resolver itself, outside `fn`, concurrent with one of its own `read`s, counts
as that read's own. If the `read` fails, rolling back may undo it and the label is just `null`.

### Changed

- `audit.log()` now checks `store.supportsTransactions` **first**: with a transaction and a
  non-transactional store, `NonTransactionalStoreError` is thrown before `resolveActor()`, before the
  actor's morph is read (`MissingMorphNameError` can no longer come out first) and before your label
  resolver runs any query. `write()` still checks it too.

### Unchanged

- A `resolveActorLabel` written for 1.0.0, with a single argument, keeps compiling and behaving as
  before: no savepoint, no extra round trip. Its row only waits if another event's `read` is pending on
  the same transaction; with no `read` pending, nothing waits.
- `ActivityBuilder` (`audit.activity()`), which never resolves a label.
- Sinks: they still never receive a transaction.
- The shape of the `activity_logs` row.

### Upgrading

- If your code calls `config.resolveActorLabel(actor)` **by hand** (outside the package), it must now
  pass the second argument: the type declares `ctx` as required so that resolvers can rely on it.

### Development

- The test suite runs on four engines: `npm test` (SQLite in memory), `npm run test:sqlite-file`,
  `npm run test:pg` and `npm run test:mysql` (`TEST_PG_URL` / `TEST_MYSQL_URL`; each run creates its own
  database with a random suffix and drops it). CI runs the three server/file modes against
  `postgres:18` and `mysql:8.4`. `pg` and `mysql2` are pinned dev dependencies.
