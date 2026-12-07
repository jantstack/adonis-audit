/**
 * `resolveActorLabel(actor, ctx)` y `ctx.read(fn)`: el nombre de quien actúa,
 * leído por la transacción del evento (1.1.0).
 *
 * Lo que se prueba es el borde entre la lectura del resolutor y la transacción
 * del llamante: que la lectura vea lo que la trx ve, que un fallo dentro de
 * ella no rompa la trx, que no se cuelgue con otras subtransacciones abiertas,
 * y que, cuando el llamante mete trabajo concurrente en la misma trx, el
 * paquete nunca le deshaga nada sin decírselo.
 *
 * Cada caso nombra el criterio del encargo (y su revisión) que fija.
 */

import { test } from '@japa/runner'
import db from '@adonisjs/lucid/services/db'
import type { TransactionClientContract } from '@adonisjs/lucid/types/database'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import ActivityLog from '../src/models/activity_log.js'
import { AuditManager } from '../src/audit_manager.js'
import { DatabaseAuditStore } from '../src/stores/database_store.js'
import { InterleavedActorLabelError, NonTransactionalStoreError } from '../src/errors.js'
import type { AuditActorLabelContext, AuditConfig, AuditEntry, AuditStore } from '../src/types.js'
import { testEngine } from './helpers/app.js'
import { entryFixture } from '../src/testing/contract.js'

// ---------------------------------------------------------------------------
// Dobles y utilidades
// ---------------------------------------------------------------------------

/**
 * Store en memoria que SÍ declara transacciones. Como el real, hay un `await`
 * entre recibir la entrada y guardarla.
 */
class MemoryTxStore implements AuditStore {
  readonly name = 'memory-tx'
  readonly supportsTransactions = true
  readonly entries: AuditEntry[] = []
  async write(entry: AuditEntry): Promise<void> {
    await new Promise((resolve) => setImmediate(resolve))
    this.entries.push(entry)
  }
}

/** Store honesto que NO sabe de transacciones. */
class FileLikeStore implements AuditStore {
  readonly name = 'file-like'
  readonly supportsTransactions = false
  async write(): Promise<void> {}
}

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Rechaza si `promise` no termina en `ms`: un cuelgue es un rojo con nombre, no un test eterno. */
function withinMs<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what}: no terminó en ${ms} ms (¿colgado?)`)), ms)
    }),
  ])
}

/**
 * Registro de TODO el SQL que pasa por el knex raíz de la conexión principal.
 * Las consultas de una trx (y de sus anidadas) suben hasta él.
 */
function recordQueries() {
  const knex: any = db.connection().getWriteClient()
  const seen: string[] = []
  const listener = (query: any) => seen.push(String(query.sql))
  knex.on('query', listener)
  return {
    seen,
    savepoints: () => seen.filter((sql) => /^SAVEPOINT audit_/i.test(sql)),
    releases: () => seen.filter((sql) => /^RELEASE SAVEPOINT audit_/i.test(sql)),
    rollbacks: () => seen.filter((sql) => /^ROLLBACK TO SAVEPOINT audit_/i.test(sql)),
    stop: () => knex.removeListener('query', listener),
  }
}

/** Una consulta que FALLA en el motor: en PG, 22P02 (uuid mal formado); en los demás, tabla inexistente. */
function failingQuery(client: TransactionClientContract) {
  if (testEngine() === 'pg') return client.from('test_accounts').where('uuid', 'no-es-un-uuid').first()
  return client.from('tabla_que_no_existe').first()
}

async function insertAccount(client: TransactionClientContract, displayName: string): Promise<string> {
  const uuid = randomUUID()
  await client.table('test_accounts').insert({
    uuid,
    email: `${uuid}@example.test`,
    display_name: displayName,
    password: 'x',
    is_active: true,
  })
  return uuid
}

async function accountExists(uuid: string): Promise<boolean> {
  const row = await db.from('test_accounts').where('uuid', uuid).first()
  return !!row
}

/** Lee el nombre de una cuenta por el cliente que `read` entrega (o, sin trx, por el pool). */
function readDisplayName(ctx: AuditActorLabelContext, uuid: string) {
  return ctx
    .read((client) => (client ?? db.connection()).from('test_accounts').where('uuid', uuid).first())
    .then((row: any) => row?.display_name ?? null)
}

function manager(config: Omit<AuditConfig, 'store'> & { store?: AuditStore }) {
  return new AuditManager({ ...config, store: config.store ?? new DatabaseAuditStore() })
}

const actorRef = (uuid: string) => ({ type: 'test_account', uuid })

/** Evento único por caso, para afirmar sin limpiar la tabla (que es de solo-inserción). */
const uniqueEvent = (name: string) => `label.${name}.${randomUUID().slice(0, 8)}`

async function auditRow(event: string) {
  return ActivityLog.query().where('event', event).first()
}

/** Ejecuta `work` en una trx y la confirma; si algo lanza, la revierte y relanza. */
async function inTrx<T>(work: (trx: TransactionClientContract) => Promise<T>): Promise<T> {
  const trx = await db.transaction()
  try {
    const result = await work(trx)
    await trx.commit()
    return result
  } catch (error) {
    if (!trx.isCompleted) await trx.rollback().catch(() => {})
    throw error
  }
}

// ---------------------------------------------------------------------------

test.group('resolveActorLabel · ctx.read sin transacción', () => {
  test('criterio 7a: sin trx, `read` pasa `undefined` y no se ejecuta ningún SAVEPOINT', async ({
    assert,
  }) => {
    const uuid = await insertAccount(db.connection() as any, 'Sin Trx')
    const received: unknown[] = []
    const audit = manager({
      resolveActorLabel: (_actor, ctx) =>
        ctx
          .read((client) => {
            received.push(client)
            return db.from('test_accounts').where('uuid', uuid).first()
          })
          .then((row: any) => row?.display_name ?? null),
    })
    const event = uniqueEvent('sin-trx')
    const log = recordQueries()
    try {
      await audit.log(event, null, { actor: actorRef(uuid) })
    } finally {
      log.stop()
    }

    assert.deepEqual(received, [undefined])
    assert.lengthOf(log.seen.filter((sql) => /SAVEPOINT/i.test(sql)), 0)
    assert.equal((await auditRow(event))?.name, 'Sin Trx')
  })

  test('un resolutor de un argumento (1.0.0) sigue funcionando igual', async ({ assert }) => {
    const audit = manager({ resolveActorLabel: (actor) => `etiqueta:${(actor as any).uuid}` })
    const event = uniqueEvent('legacy')
    await audit.log(event, null, { actor: actorRef('abc') })
    assert.equal((await auditRow(event))?.name, 'etiqueta:abc')
  })
})

test.group('resolveActorLabel · ctx.read con transacción', () => {
  test('criterio 7b: con trx y un resolutor que NO llama a `read`, cero SAVEPOINT', async ({
    assert,
  }) => {
    const audit = manager({ resolveActorLabel: () => 'fijo' })
    const event = uniqueEvent('sin-read')
    const log = recordQueries()
    try {
      await inTrx((trx) => audit.log(event, null, { trx, actor: actorRef('x') }))
    } finally {
      log.stop()
    }
    assert.lengthOf(log.seen.filter((sql) => /SAVEPOINT/i.test(sql)), 0)
    assert.equal((await auditRow(event))?.name, 'fijo')
  })

  test('criterio 2: con trx, `read` ve las filas NO confirmadas de esa trx', async ({ assert }) => {
    const event = uniqueEvent('no-confirmadas')
    let seenClient: unknown
    await inTrx(async (trx) => {
      const uuid = await insertAccount(trx, 'Aún Sin Confirmar')
      const audit = manager({
        resolveActorLabel: (_actor, ctx) =>
          ctx
            .read((client) => {
              seenClient = client
              // Igual que un consumidor real: si no hay trx, iría por el pool.
              return (client ?? db.connection()).from('test_accounts').where('uuid', uuid).first()
            })
            .then((row: any) => row?.display_name ?? null),
      })
      await audit.log(event, null, { trx, actor: actorRef(uuid) })
    })
    assert.equal((await auditRow(event))?.name, 'Aún Sin Confirmar')
    assert.isDefined(seenClient)
  })
    // Con :memory: y pool 1/1, si `read` no entregara la trx (el mutante), la
    // lectura esperaría la única conexión, que retiene la propia trx: 60 s de
    // espera hasta el plazo del pool en vez de un rojo limpio.
    .skip(testEngine() === 'sqlite', 'sqlite :memory: tiene pool 1/1: el mutante espera 60 s en vez de dar rojo')

  test('criterio 3: una consulta que FALLA dentro de `read` no aborta la trx (22P02 en PG)', async ({
    assert,
  }) => {
    const event = uniqueEvent('falla')
    let later = ''
    await inTrx(async (trx) => {
      const audit = manager({
        resolveActorLabel: (_actor, ctx) => ctx.read((client) => failingQuery(client!)).then(() => 'nunca'),
      })
      await audit.log(event, null, { trx, actor: actorRef('x') })
      later = await insertAccount(trx, 'Escritura Posterior')
    })
    const row = await auditRow(event)
    assert.isNotNull(row, 'la fila de auditoría se confirma')
    assert.isNull(row!.name, 'la etiqueta que falló queda en null')
    assert.isTrue(await accountExists(later), 'la escritura posterior del llamante se confirma')
  })

  test('criterio 4: lo mismo si el resolutor se TRAGA el error dentro de `fn`', async ({ assert }) => {
    const event = uniqueEvent('tragado')
    let later = ''
    await inTrx(async (trx) => {
      const audit = manager({
        resolveActorLabel: (_actor, ctx) =>
          ctx.read(async (client) => {
            try {
              await failingQuery(client!)
            } catch {
              return 'tragado'
            }
            return 'nunca'
          }),
      })
      await audit.log(event, null, { trx, actor: actorRef('x') })
      later = await insertAccount(trx, 'Escritura Posterior')
    })
    const row = await auditRow(event)
    assert.isNotNull(row, 'la fila de auditoría se confirma')
    assert.isTrue(await accountExists(later), 'la escritura posterior del llamante se confirma')
    if (testEngine() === 'pg') {
      // En PG la subtransacción quedó abortada: el RELEASE falla, se revierte
      // al savepoint y la etiqueta queda en null aunque `fn` "terminara bien".
      assert.isNull(row!.name)
    } else {
      // En SQLite y MySQL un fallo no aborta nada: `fn` terminó bien de verdad.
      assert.equal(row!.name, 'tragado')
    }
  })

  test('criterio 5: dos `log` con Promise.all sobre la misma trx, los dos con `read`', async ({
    assert,
  }) => {
    const [eventA, eventB] = [uniqueEvent('par-a'), uniqueEvent('par-b')]
    const log = recordQueries()
    let later = ''
    try {
      await inTrx(async (trx) => {
        const a = await insertAccount(trx, 'Ana')
        const b = await insertAccount(trx, 'Bruno')
        const audit = manager({
          resolveActorLabel: (actor, ctx) => readDisplayName(ctx, (actor as any).uuid),
        })
        await Promise.all([
          audit.log(eventA, null, { trx, actor: actorRef(a) }),
          audit.log(eventB, null, { trx, actor: actorRef(b) }),
        ])
        later = await insertAccount(trx, 'Después del par')
      })
    } finally {
      log.stop()
    }
    assert.equal((await auditRow(eventA))?.name, 'Ana')
    assert.equal((await auditRow(eventB))?.name, 'Bruno')
    assert.isTrue(await accountExists(later), 'la trx sigue sana')
    // Sin cola, los dos savepoints se cruzan, cada uno ve las consultas del
    // otro como ajenas y ninguno se libera.
    assert.lengthOf(log.savepoints(), 2)
    assert.lengthOf(log.releases(), 2, 'tantos RELEASE como SAVEPOINT')
    assert.lengthOf(log.rollbacks(), 0)
  })

  test('criterio 10: cada `read` abre un savepoint con nombre ÚNICO y seguro', async ({ assert }) => {
    const log = recordQueries()
    try {
      await inTrx(async (trx) => {
        const audit = manager({ resolveActorLabel: (_a, ctx) => ctx.read(() => 'x') })
        await audit.log(uniqueEvent('nombre-1'), null, { trx, actor: actorRef('x') })
        await audit.log(uniqueEvent('nombre-2'), null, { trx, actor: actorRef('x') })
      })
    } finally {
      log.stop()
    }
    const names = log.savepoints().map((sql) => sql.replace(/^SAVEPOINT\s+/i, '').replace(/;$/, ''))
    assert.lengthOf(names, 2)
    assert.notEqual(names[0], names[1], 'un nombre fijo pisaría un savepoint homónimo del llamante')
    for (const name of names) assert.match(name, /^[a-z][a-z0-9_]*$/)
  })

  test('criterio 6a: con una `trx.transaction()` del llamante abierta, un `log` con `read` sobre la exterior no se cuelga', async ({
    assert,
  }) => {
    const event = uniqueEvent('anidada-abierta')
    const trx = await db.transaction()
    const nested = await trx.transaction()
    try {
      const uuid = await insertAccount(trx, 'Exterior')
      await insertAccount(nested, 'Anidada')
      const audit = manager({ resolveActorLabel: (_a, ctx) => readDisplayName(ctx, uuid) })
      await withinMs(audit.log(event, null, { trx, actor: actorRef(uuid) }), 5000, 'log con una anidada abierta')
      await nested.commit()
      await trx.commit()
    } finally {
      if (!nested.isCompleted) await nested.rollback().catch(() => {})
      if (!trx.isCompleted) await trx.rollback().catch(() => {})
    }
    assert.equal((await auditRow(event))?.name, 'Exterior')
  }).timeout(15_000)

  test('criterio 6b: reentrada — un `read` dentro de `read`, y un `log` dentro de `fn` sobre la misma trx, no se cuelgan', async ({
    assert,
  }) => {
    const [outer, inner] = [uniqueEvent('reentrada'), uniqueEvent('reentrada-dentro')]
    await withinMs(
      inTrx(async (trx) => {
        const uuid = await insertAccount(trx, 'Reentrante')
        const innerAudit = manager({ resolveActorLabel: (_a, ctx) => readDisplayName(ctx, uuid) })
        const audit = manager({
          resolveActorLabel: (_a, ctx) =>
            ctx.read(async (client) => {
              const nestedName = await readDisplayName(ctx, uuid)
              await innerAudit.log(inner, null, { trx: client, actor: actorRef(uuid) })
              return `${nestedName}!`
            }),
        })
        await audit.log(outer, null, { trx, actor: actorRef(uuid) })
      }),
      5000,
      'reentrada'
    )
    assert.equal((await auditRow(outer))?.name, 'Reentrante!')
    assert.equal((await auditRow(inner))?.name, 'Reentrante')
  }).timeout(15_000)

  test('reentrada desde el resolutor: un `log` con `read` sobre la misma trx DESPUÉS de un `read` (fuera de `fn`) no se cuelga', async ({
    assert,
  }) => {
    const [outer, inner] = [uniqueEvent('desde-resolutor'), uniqueEvent('desde-resolutor-dentro')]
    await withinMs(
      inTrx(async (trx) => {
        const uuid = await insertAccount(trx, 'Desde el Resolutor')
        const innerAudit = manager({ resolveActorLabel: (_a, ctx) => readDisplayName(ctx, uuid) })
        const audit = manager({
          resolveActorLabel: async (_a, ctx) => {
            const name = await readDisplayName(ctx, uuid)
            // El evento exterior ya tomó el turno de la conexión con su `read`;
            // este `log` va fuera de `fn` pero DENTRO de su resolución.
            await innerAudit.log(inner, null, { trx, actor: actorRef(uuid) })
            return name
          },
        })
        await audit.log(outer, null, { trx, actor: actorRef(uuid) })
      }),
      5000,
      'log desde el resolutor'
    )
    assert.equal((await auditRow(outer))?.name, 'Desde el Resolutor')
    assert.equal((await auditRow(inner))?.name, 'Desde el Resolutor')
  }).timeout(15_000)

  test('criterio 8: store sin transacciones + trx ⇒ el error sale ANTES de cualquier consulta del resolutor', async ({
    assert,
  }) => {
    let calls = 0
    const audit = manager({
      store: new FileLikeStore(),
      resolveActorLabel: (_a, ctx) => {
        calls++
        return ctx.read(() => 'x')
      },
    })
    const log = recordQueries()
    const trx = await db.transaction()
    try {
      const before = log.seen.length
      await assert.rejects(
        () => audit.log(uniqueEvent('no-tx'), null, { trx, actor: actorRef('x') }),
        NonTransactionalStoreError as any
      )
      assert.equal(calls, 0, 'el resolutor no llegó a invocarse')
      assert.equal(log.seen.length, before, 'ni una consulta')
    } finally {
      log.stop()
      await trx.rollback()
    }
  })

  test('el manager espera los `read` pendientes antes de escribir (un resolutor que no espera no se lleva la fila)', async ({
    assert,
  }) => {
    const event = uniqueEvent('apresurado')
    await inTrx(async (trx) => {
      const audit = manager({
        resolveActorLabel: (_a, ctx) => {
          // No se espera a `read`: el resolutor devuelve antes de que la
          // lectura falle y se revierta al savepoint.
          void ctx.read(async (client) => {
            await sleep(50)
            await failingQuery(client!)
          })
          return 'apresurado'
        },
      })
      await audit.log(event, null, { trx, actor: actorRef('x') })
      // El llamante sigue trabajando en la trx un rato: si el manager no
      // esperara la lectura, su ROLLBACK TO caería aquí, después de la fila.
      await sleep(150)
    })
    const row = await auditRow(event)
    assert.isNotNull(row, 'la fila de auditoría no la deshace un ROLLBACK TO posterior')
    assert.isNull(row!.name, 'la lectura que se revirtió deja la etiqueta en null')
  })

  test('un `read` después de cerrar la resolución rechaza sin ejecutar SQL', async ({ assert }) => {
    let saved: AuditActorLabelContext | undefined
    const audit = manager({
      store: new MemoryTxStore(),
      resolveActorLabel: (_a, ctx) => {
        saved = ctx
        return 'x'
      },
    })
    const log = recordQueries()
    const trx = await db.transaction()
    try {
      await audit.log(uniqueEvent('tarde'), null, { trx, actor: actorRef('x') })
      let called = false
      const before = log.seen.length
      await assert.rejects(() =>
        saved!.read(() => {
          called = true
        })
      )
      assert.isFalse(called)
      assert.equal(log.seen.length, before)
    } finally {
      log.stop()
      await trx.rollback()
    }
  })

  test('un fallo al ABRIR el savepoint sale del `log` aunque el resolutor se lo trague', async ({
    assert,
  }) => {
    const trx = await db.transaction()
    await trx.commit()
    const store = new MemoryTxStore()
    const audit = manager({
      store,
      resolveActorLabel: (_a, ctx) => ctx.read(() => 'x').catch(() => 'tragado'),
    })
    await assert.rejects(() => audit.log(uniqueEvent('abrir'), null, { trx, actor: actorRef('x') }))
    assert.lengthOf(store.entries, 0, 'no se escribe con una trx que ya no es fiable')
  })

  test('un fallo en el ROLLBACK TO sale del `log` aunque el resolutor se lo trague', async ({
    assert,
  }) => {
    const store = new MemoryTxStore()
    const log = recordQueries()
    const trx = await db.transaction()
    try {
      const audit = manager({
        store,
        resolveActorLabel: (_a, ctx) =>
          ctx
            .read(async (client) => {
              // `fn` libera por su cuenta el savepoint de la etiqueta y lanza:
              // el ROLLBACK TO del paquete ya no tiene a dónde volver.
              const name = log.savepoints().at(-1)!.replace(/^SAVEPOINT\s+/i, '')
              await client!.rawQuery(`RELEASE SAVEPOINT ${name}`)
              throw new Error('fn falla')
            })
            .catch(() => 'tragado'),
      })
      await assert.rejects(() => audit.log(uniqueEvent('rollback-to'), null, { trx, actor: actorRef('x') }))
      assert.lengthOf(store.entries, 0)
    } finally {
      log.stop()
      if (!trx.isCompleted) await trx.rollback().catch(() => {})
    }
  })
})

/**
 * Monta la intercalación de forma determinista: la etiqueta abre su
 * savepoint; la hermana abre una `trx.transaction()` y escribe; la etiqueta
 * termina (bien o mal) con la hermana aún abierta; luego la hermana confirma.
 */
async function interleave(
  trx: TransactionClientContract,
  label: 'ok' | 'throws' | 'swallowed',
  store?: AuditStore
) {
  const labelOpen = deferred()
  const siblingWrote = deferred()
  const event = uniqueEvent(`intercalada-${label}`)
  const audit = manager({
    store,
    resolveActorLabel: (_a, ctx) =>
      ctx.read(async (client) => {
        labelOpen.resolve()
        await siblingWrote.promise
        if (label === 'throws') await failingQuery(client!)
        if (label === 'swallowed') await failingQuery(client!).catch(() => null)
        return 'Etiqueta'
      }),
  })
  const logPromise = audit.log(event, null, { trx, actor: actorRef('x') })
  // Que el rechazo no quede sin manejar mientras la hermana trabaja.
  logPromise.catch(() => {})

  await labelOpen.promise
  const nested = await trx.transaction()
  const siblingUuid = await insertAccount(nested, 'Hermana')
  siblingWrote.resolve()
  const logOutcome = await logPromise.then(
    () => ({ ok: true as const }),
    (error: unknown) => ({ ok: false as const, error })
  )
  let nestedCommit: unknown = null
  try {
    await nested.commit()
  } catch (error) {
    nestedCommit = error
  }
  return { event, siblingUuid, logOutcome, nestedCommit }
}

/**
 * El residuo declarado: `RELEASE x` y `ROLLBACK TO x` destruyen también los
 * savepoints creados DESPUÉS de `x`. Si el llamante intercala trabajo en la
 * misma trx mientras la etiqueta está dentro de `read`, el paquete:
 *  - cara 1 (la lectura va bien): NO libera su savepoint (muere en el COMMIT),
 *    así que la anidada hermana se cierra bien y sus datos se confirman;
 *  - cara 2 (la lectura falla): vuelve a su savepoint —lo que deshace también
 *    lo intercalado— y el `log` LANZA, para que nadie lo pierda en silencio.
 */
test.group('resolveActorLabel · trabajo concurrente del llamante en la misma trx', () => {

  test('cara 1: la etiqueta va bien con una hermana intercalada ⇒ el savepoint de la hermana no se destruye y sus datos se confirman', async ({
    assert,
  }) => {
    const log = recordQueries()
    let result!: Awaited<ReturnType<typeof interleave>>
    try {
      result = await withinMs(
        inTrx((trx) => interleave(trx, 'ok')),
        5000,
        'cara 1'
      )
    } finally {
      log.stop()
    }
    assert.isTrue(result.logOutcome.ok, 'el log termina bien')
    assert.isNull(result.nestedCommit, 'la anidada hermana se cierra bien')
    assert.isTrue(await accountExists(result.siblingUuid), 'la escritura de la hermana se confirma')
    assert.equal((await auditRow(result.event))?.name, 'Etiqueta')
    assert.lengthOf(log.rollbacks(), 0, 'con éxito no se vuelve al savepoint')
    assert.lengthOf(log.releases(), 0, 'con consultas ajenas no se libera el savepoint de la etiqueta')
  }).timeout(15_000)

  test('cara 2: la etiqueta falla con una hermana intercalada ⇒ el `log` LANZA InterleavedActorLabelError', async ({
    assert,
  }) => {
    const trx = await db.transaction()
    try {
      const result = await withinMs(interleave(trx, 'throws'), 5000, 'cara 2')
      assert.isFalse(result.logOutcome.ok, 'el log no puede terminar bien: deshizo trabajo del llamante')
      const error = (result.logOutcome as any).error
      assert.instanceOf(error, InterleavedActorLabelError)
      assert.equal(error.code, 'E_AUDIT_LABEL_INTERLEAVED')
    } finally {
      if (!trx.isCompleted) await trx.rollback().catch(() => {})
    }
  }).timeout(15_000)
})

test.group('resolveActorLabel · trabajo concurrente del llamante (fallo tragado)', () => {
  /**
   * La variante que el D-14 corregido no cubría: la lectura falla pero el
   * resolutor se lo traga DENTRO de `fn`, con una hermana intercalada. Como
   * hubo SQL ajeno, el paquete no libera el savepoint (eso destruiría el de la
   * hermana) — pero en PG la subtransacción quedó abortada, y sin RELEASE nadie
   * lo notaría: con un store que no escribe por la trx, el COMMIT del llamante
   * devolvería ROLLBACK sin error y se llevaría la escritura de la hermana.
   * El paquete sondea la subtransacción antes de dejarla abierta.
   */
  test('fallo tragado dentro de `fn` con una hermana intercalada ⇒ en PG el `log` LANZA; en los demás motores todo se confirma', async ({
    assert,
  }) => {
    const store = new MemoryTxStore()
    const trx = await db.transaction()
    let result!: Awaited<ReturnType<typeof interleave>>
    try {
      result = await withinMs(interleave(trx, 'swallowed', store), 5000, 'fallo tragado')
      if (result.logOutcome.ok) await trx.commit()
    } finally {
      if (!trx.isCompleted) await trx.rollback().catch(() => {})
    }
    if (testEngine() === 'pg') {
      assert.isFalse(result.logOutcome.ok, 'en PG la subtransacción quedó abortada: no se puede seguir callado')
      assert.instanceOf((result.logOutcome as any).error, InterleavedActorLabelError)
    } else {
      assert.isTrue(result.logOutcome.ok, 'en SQLite y MySQL un fallo no aborta nada')
      assert.isTrue(await accountExists(result.siblingUuid), 'la escritura de la hermana se confirma')
      assert.deepEqual(store.entries.map((entry) => entry.name), ['Etiqueta'])
    }
  }).timeout(15_000)
})

/**
 * Ronda C1 (auditoría de E1). Lo «ajeno» para un savepoint de etiqueta es el
 * SQL de OTRA resolución (otro evento, un `log` lanzado dentro de `fn`) o del
 * llamante; el del propio resolutor, en cualquiera de sus `read`, no lo es.
 * Y el turno de la conexión cubre cada `read` y la escritura de la fila, nunca
 * el resolutor entero.
 */
test.group('resolveActorLabel · ronda C1', () => {
  /** Monta C1: dentro de `fn`, un `log` con la trx de `fn`; después, `fn` falla. */
  async function logInsideFailingFn(trx: TransactionClientContract) {
    const [outer, inner] = [uniqueEvent('c1-exterior'), uniqueEvent('c1-dentro')]
    const innerAudit = manager({})
    let innerResolved = false
    const audit = manager({
      resolveActorLabel: (_a, ctx) =>
        ctx.read(async (client) => {
          await innerAudit.log(inner, null, { trx: client, actor: actorRef('dentro') })
          innerResolved = true
          await failingQuery(client!)
          return 'nunca'
        }),
    })
    const outcome = await audit.log(outer, null, { trx, actor: actorRef('fuera') }).then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error })
    )
    return { outer, inner, outcome, innerResolved: () => innerResolved }
  }

  test('C1: un `log` con trx dentro de `fn` y después un fallo de `fn` ⇒ el `log` exterior LANZA E_AUDIT_LABEL_INTERLEAVED; si el llamante revierte, no queda nada a medias', async ({
    assert,
  }) => {
    const trx = await db.transaction()
    let result!: Awaited<ReturnType<typeof logInsideFailingFn>>
    try {
      result = await withinMs(logInsideFailingFn(trx), 5000, 'C1')
    } finally {
      // El llamante reacciona al error como se le pide: revierte.
      if (!trx.isCompleted) await trx.rollback()
    }
    assert.isTrue(result.innerResolved(), 'el `log` interior había terminado bien')
    assert.isFalse(result.outcome.ok, 'el ROLLBACK TO se llevó la fila del `log` interior: no puede callarse')
    const error = (result.outcome as any).error
    assert.instanceOf(error, InterleavedActorLabelError)
    assert.equal(error.code, 'E_AUDIT_LABEL_INTERLEAVED')
    assert.isNull(await auditRow(result.outer))
    assert.isNull(await auditRow(result.inner))
  }).timeout(15_000)

  test('C1: si el llamante confirma pese al error, el estado es coherente: ni la fila exterior ni la interior (y se le avisó)', async ({
    assert,
  }) => {
    const trx = await db.transaction()
    let result!: Awaited<ReturnType<typeof logInsideFailingFn>>
    let later = ''
    try {
      result = await withinMs(logInsideFailingFn(trx), 5000, 'C1 confirmando')
      // La trx sigue sana: el llamante puede seguir escribiendo y confirmar.
      later = await insertAccount(trx, 'Tras el aviso')
      await trx.commit()
    } finally {
      if (!trx.isCompleted) await trx.rollback().catch(() => {})
    }
    assert.isFalse(result.outcome.ok, 'se avisó al llamante')
    assert.instanceOf((result.outcome as any).error, InterleavedActorLabelError)
    assert.isNull(await auditRow(result.outer), 'el `log` exterior lanzó antes de escribir')
    assert.isNull(await auditRow(result.inner), 'la fila interior se deshizo, y el error lo dijo')
    assert.isTrue(await accountExists(later), 'la trx del llamante quedó sana')
  }).timeout(15_000)

  test('M2: un `read` interior que falla mientras el `read` exterior del MISMO resolutor consulta NO lanza: etiqueta null y la fila se escribe', async ({
    assert,
  }) => {
    const event = uniqueEvent('m2')
    const outcome = await withinMs(
      inTrx(async (trx) => {
        const uuid = await insertAccount(trx, 'Mismo Resolutor')
        const audit = manager({
          resolveActorLabel: (_a, ctx) =>
            ctx.read(async (client) => {
              const innerOpen = deferred()
              const outerQueried = deferred()
              const inner = ctx.read(async (c) => {
                innerOpen.resolve()
                await outerQueried.promise
                await failingQuery(c!)
                return 'nunca'
              })
              await innerOpen.promise
              // Consulta del read EXTERIOR dentro de la ventana del interior.
              const row: any = await client!.from('test_accounts').where('uuid', uuid).first()
              outerQueried.resolve()
              await inner.catch(() => null)
              return row?.display_name ?? null
            }),
        })
        return audit.log(event, null, { trx, actor: actorRef(uuid) }).then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ ok: false as const, error })
        )
      }),
      5000,
      'M2'
    )
    assert.isTrue(outcome.ok, 'todo el SQL era del propio resolutor')
    const row = await auditRow(event)
    assert.isNotNull(row, 'la fila se escribe')
    assert.isNull(row!.name, 'la lectura que volvió a su savepoint deja la etiqueta en null')
  }).timeout(15_000)

  test('A1: dos `log` en Promise.all sobre la misma trx con una caché de `ctx.read` compartida entre eventos no se cuelgan', async ({
    assert,
  }) => {
    const [eventA, eventB] = [uniqueEvent('a1-a'), uniqueEvent('a1-b')]
    await withinMs(
      inTrx(async (trx) => {
        const a = await insertAccount(trx, 'Ana')
        const b = await insertAccount(trx, 'Bea')
        const org = await insertAccount(trx, 'Org')
        const cache = new Map<string, Promise<string | null>>()
        const memo = (key: string, load: () => Promise<string | null>) => {
          if (!cache.has(key)) cache.set(key, load())
          return cache.get(key)!
        }
        const bRegistered = deferred()
        const audit = manager({
          resolveActorLabel: async (actor, ctx) => {
            const uuid = (actor as any).uuid
            if (uuid === a) {
              // A lee su usuario (toma el turno) y, cuando B ya registró la
              // org en la caché, la pide: acierta y espera la lectura de B.
              const user = await readDisplayName(ctx, a)
              await bRegistered.promise
              return `${user}@${await memo('org', () => readDisplayName(ctx, org))}`
            }
            const orgName = memo('org', () => readDisplayName(ctx, org))
            bRegistered.resolve()
            return `${await readDisplayName(ctx, b)}@${await orgName}`
          },
        })
        await Promise.all([
          audit.log(eventA, null, { trx, actor: actorRef(a) }),
          audit.log(eventB, null, { trx, actor: actorRef(b) }),
        ])
      }),
      5000,
      'A1'
    )
    assert.equal((await auditRow(eventA))?.name, 'Ana@Org')
    assert.equal((await auditRow(eventB))?.name, 'Bea@Org')
  }).timeout(15_000)
})

/**
 * Ronda C1-2 (reataque de la ronda C1).
 *  - N1: la decisión (a) vale para TODA escritura de auditoría dentro de `fn`,
 *    no solo para `log()`: también `activity().log()` y `write()`.
 *  - N2: el turno de escritura solo se toma si hay un `read` pendiente en la
 *    conexión, y se suelta antes de los sinks: quien no usa `ctx.read` no
 *    espera a nadie, como en 1.0.0.
 */
test.group('resolveActorLabel · ronda C1-2', () => {
  /** Dentro de `fn`, una escritura de auditoría con la trx de `fn` por `write`; después `fn` falla. */
  async function writeInsideFailingFn(
    trx: TransactionClientContract,
    write: (inner: AuditManager, event: string, client: TransactionClientContract) => Promise<void>
  ) {
    const [outer, inner] = [uniqueEvent('n1-exterior'), uniqueEvent('n1-dentro')]
    const innerAudit = manager({})
    let innerDone = false
    const audit = manager({
      resolveActorLabel: (_a, ctx) =>
        ctx.read(async (client) => {
          await write(innerAudit, inner, client!)
          innerDone = true
          await failingQuery(client!)
          return 'nunca'
        }),
    })
    const outcome = await audit.log(outer, null, { trx, actor: actorRef('fuera') }).then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error })
    )
    return { outer, inner, outcome, innerDone: () => innerDone }
  }

  for (const [via, write] of [
    [
      '`activity().log()`',
      (m: AuditManager, event: string, client: TransactionClientContract) =>
        m.activity().making(event).queryOptions({ trx: client }).log(),
    ],
    [
      '`write()`',
      (m: AuditManager, event: string, client: TransactionClientContract) =>
        m.write(entryFixture({ event }), { trx: client }),
    ],
  ] as const) {
    test(`N1: una escritura por ${via} con trx dentro de \`fn\` y después un fallo de \`fn\` ⇒ el \`log\` exterior LANZA E_AUDIT_LABEL_INTERLEAVED`, async ({
      assert,
    }) => {
      const trx = await db.transaction()
      let result!: Awaited<ReturnType<typeof writeInsideFailingFn>>
      try {
        result = await withinMs(writeInsideFailingFn(trx, write), 5000, `N1 ${via}`)
      } finally {
        if (!trx.isCompleted) await trx.rollback()
      }
      assert.isTrue(result.innerDone(), 'la escritura interior había terminado bien')
      assert.isFalse(result.outcome.ok, 'el ROLLBACK TO se llevó la fila interior: no puede callarse')
      assert.instanceOf((result.outcome as any).error, InterleavedActorLabelError)
      assert.isNull(await auditRow(result.outer))
      assert.isNull(await auditRow(result.inner))
    }).timeout(15_000)
  }

  test('N2: un sink que llama a `audit.log` con la misma trx no se cuelga (resolutor de un argumento, como en 1.0.0)', async ({
    assert,
  }) => {
    const [outer, inner] = [uniqueEvent('n2-sink'), uniqueEvent('n2-sink-dentro')]
    let audit!: AuditManager
    let fired = false
    let sinkTrx: TransactionClientContract | undefined
    audit = manager({
      resolveActorLabel: (actor) => `etiqueta:${(actor as any).uuid}`,
      sinks: [
        {
          name: 'reentrante',
          emit: async (entry) => {
            if (fired || entry.event !== outer) return
            fired = true
            await audit.log(inner, null, { trx: sinkTrx, actor: actorRef('sink') })
          },
        },
      ],
    })
    await withinMs(
      inTrx(async (trx) => {
        sinkTrx = trx
        await audit.log(outer, null, { trx, actor: actorRef('fuera') })
      }),
      5000,
      'N2 sink'
    )
    assert.equal((await auditRow(outer))?.name, 'etiqueta:fuera')
    assert.equal((await auditRow(inner))?.name, 'etiqueta:sink')
  }).timeout(15_000)

  test('N2: con un `read` de otro evento abierto, la escritura espera su turno y lo SUELTA antes de los sinks (un sink que registra con `read` no se cuelga)', async ({
    assert,
  }) => {
    const [first, outer, inner] = [uniqueEvent('n2-abierto'), uniqueEvent('n2-turno'), uniqueEvent('n2-turno-dentro')]
    await withinMs(
      inTrx(async (trx) => {
        const uuid = await insertAccount(trx, 'Con Turno')
        const firstOpen = deferred()
        const opener = manager({
          resolveActorLabel: (_a, ctx) =>
            ctx.read(async (client) => {
              firstOpen.resolve()
              await sleep(50)
              const row: any = await client!.from('test_accounts').where('uuid', uuid).first()
              return row?.display_name ?? null
            }),
        })
        const reader = manager({ resolveActorLabel: (_a, ctx) => readDisplayName(ctx, uuid) })
        let fired = false
        const audit = manager({
          resolveActorLabel: () => 'sin read',
          sinks: [
            {
              name: 'reentrante-con-read',
              emit: async (entry) => {
                if (fired || entry.event !== outer) return
                fired = true
                await reader.log(inner, null, { trx, actor: actorRef(uuid) })
              },
            },
          ],
        })
        const opening = opener.log(first, null, { trx, actor: actorRef(uuid) })
        await firstOpen.promise
        // El `read` de `first` está abierto: la escritura de `outer` toma el turno.
        await Promise.all([opening, audit.log(outer, null, { trx, actor: actorRef(uuid) })])
      }),
      5000,
      'N2 turno y sinks'
    )
    assert.equal((await auditRow(first))?.name, 'Con Turno')
    assert.equal((await auditRow(outer))?.name, 'sin read')
    assert.equal((await auditRow(inner))?.name, 'Con Turno')
  }).timeout(15_000)

  test('N2: sin ningún `read` en la conexión, dos escrituras concurrentes no se serializan (un store que las coordina no se cuelga, como en 1.0.0)', async ({
    assert,
  }) => {
    const [a, b] = [uniqueEvent('n2-a'), uniqueEvent('n2-b')]
    const bStarted = deferred()
    // Store transaccional que coordina dos eventos: el de `a` espera a que
    // haya empezado el de `b`. En 1.0.0 las dos escrituras corren a la vez.
    class CoordinatingStore extends DatabaseAuditStore {
      async write(entry: AuditEntry, options?: any): Promise<void> {
        if (entry.event === b) bStarted.resolve()
        if (entry.event === a) await bStarted.promise
        await super.write(entry, options)
      }
    }
    const audit = manager({ store: new CoordinatingStore(), resolveActorLabel: () => 'sin read' })
    await withinMs(
      inTrx((trx) =>
        Promise.all([
          audit.log(a, null, { trx, actor: actorRef('a') }),
          audit.log(b, null, { trx, actor: actorRef('b') }),
        ]).then(() => {})
      ),
      5000,
      'N2 sin read'
    )
    assert.isNotNull(await auditRow(a))
    assert.isNotNull(await auditRow(b))
  }).timeout(15_000)

  /**
   * La intercalación SAVEPOINT B → INSERT de A → fallo de B → ROLLBACK TO B,
   * en Promise.all: o quedan las dos filas, o alguien lanza. Nunca pérdida
   * silenciosa. A con etiqueta (con y sin `read` propio) y sin resolutor.
   */
  for (const variant of ['A sin resolutor', 'A con resolutor sin read', 'A con read'] as const) {
    test(`N2: SAVEPOINT B → INSERT de A → fallo de B, ${variant}: las dos filas quedan o alguien lanza`, async ({
      assert,
    }) => {
      const [eventA, eventB] = [uniqueEvent('n2-ia'), uniqueEvent('n2-ib')]
      const trx = await db.transaction()
      let outcomes!: { ok: boolean; error?: unknown }[]
      try {
        const uuid = await insertAccount(trx, 'Intercalada')
        const bOpen = deferred()
        const auditB = manager({
          resolveActorLabel: (_a, ctx) =>
            ctx.read(async (client) => {
              bOpen.resolve()
              await sleep(30)
              await failingQuery(client!)
              return 'nunca'
            }),
        })
        const auditA = manager(
          variant === 'A sin resolutor'
            ? {}
            : variant === 'A con resolutor sin read'
              ? { resolveActorLabel: () => 'A' }
              : { resolveActorLabel: (_a, ctx) => readDisplayName(ctx, uuid) }
        )
        const settle = (p: Promise<void>) =>
          p.then(
            () => ({ ok: true }),
            (error: unknown) => ({ ok: false, error })
          )
        const logB = settle(auditB.log(eventB, null, { trx, actor: actorRef('b') }))
        await bOpen.promise
        const logA = settle(auditA.log(eventA, null, { trx, actor: actorRef(uuid) }))
        outcomes = await withinMs(Promise.all([logA, logB]), 5000, 'intercalación')
        await trx.commit()
      } finally {
        if (!trx.isCompleted) await trx.rollback().catch(() => {})
      }
      const rowA = await auditRow(eventA)
      const someoneThrew = outcomes.some((o) => !o.ok)
      assert.isTrue(rowA !== null || someoneThrew, 'la fila de A no puede perderse en silencio')
      for (const outcome of outcomes.filter((o) => !o.ok)) {
        assert.instanceOf(outcome.error, InterleavedActorLabelError, 'quien lanza, lanza por la intercalación')
      }
      if (!someoneThrew) assert.isNotNull(await auditRow(eventB), 'nadie lanzó: las dos filas quedan')
    }).timeout(15_000)
  }

  /**
   * La carrera de N2: A comprueba «no hay `read` pendiente», se salta el
   * turno, y B abre su savepoint ANTES de que salga el INSERT de A. El INSERT
   * cae en la ventana de B como SQL ajeno: si B falla, B LANZA.
   */
  test('N2: carrera — A se salta el turno y su INSERT cae en la ventana de B; B falla ⇒ B LANZA E_AUDIT_LABEL_INTERLEAVED', async ({
    assert,
  }) => {
    const [eventA, eventB] = [uniqueEvent('n2-ca'), uniqueEvent('n2-cb')]
    const aChecked = deferred()
    const aMayInsert = deferred()
    const aInserted = deferred()
    // Store real con un `await` entre recibir la entrada y escribirla: ahí
    // se abre la ventana de B.
    class SlowStore extends DatabaseAuditStore {
      async write(entry: AuditEntry, options?: any): Promise<void> {
        aChecked.resolve()
        await aMayInsert.promise
        await super.write(entry, options)
        aInserted.resolve()
      }
    }
    const auditA = manager({ store: new SlowStore() })
    const auditB = manager({
      resolveActorLabel: (_a, ctx) =>
        ctx.read(async (client) => {
          aMayInsert.resolve()
          await aInserted.promise
          await failingQuery(client!)
          return 'nunca'
        }),
    })
    const trx = await db.transaction()
    let outcomes!: { ok: boolean; error?: unknown }[]
    try {
      const settle = (p: Promise<void>) =>
        p.then(
          () => ({ ok: true }),
          (error: unknown) => ({ ok: false, error })
        )
      const logA = settle(auditA.log(eventA, null, { trx, actor: actorRef('a') }))
      await aChecked.promise
      const logB = settle(auditB.log(eventB, null, { trx, actor: actorRef('b') }))
      outcomes = await withinMs(Promise.all([logA, logB]), 5000, 'carrera')
    } finally {
      await trx.rollback().catch(() => {})
    }
    assert.isTrue(outcomes[0].ok, 'A terminó bien antes de que B fallara')
    assert.isFalse(outcomes[1].ok, 'B deshizo la fila de A: lanza')
    assert.instanceOf(outcomes[1].error, InterleavedActorLabelError)
  }).timeout(15_000)
})

/**
 * Corrección M-A y B-A (segundo reataque de E1).
 *  - M-A: un `fn` que no termina en una trx ya revertida no puede envenenar la
 *    conexión física para la siguiente trx que caiga en ella.
 *  - B-A: la marca propia de `log()` no es redundante con la de `write()`.
 */
test.group('resolveActorLabel · corrección M-A', () => {
  /** Abre transacciones hasta que una cae en la conexión física `conn`; revierte las demás. */
  async function transactionOn(conn: object): Promise<TransactionClientContract> {
    const others: TransactionClientContract[] = []
    try {
      for (let i = 0; i < 10; i++) {
        const candidate = await db.transaction()
        if ((await (candidate.knexClient as any).client.acquireConnection()) === conn) return candidate
        others.push(candidate)
      }
      throw new Error('ninguna transacción cayó en la conexión física pedida')
    } finally {
      for (const other of others) await other.rollback()
    }
  }

  test('M-A: un `fn` que no termina en una trx ya revertida no cuelga los `log` ni los `read` de otra trx sobre la MISMA conexión física', async ({
    assert,
  }) => {
    const [hung, bare, oneArg, withRead] = [
      uniqueEvent('ma-colgado'),
      uniqueEvent('ma-sin-resolutor'),
      uniqueEvent('ma-un-argumento'),
      uniqueEvent('ma-con-read'),
    ]
    const fnOpen = deferred()
    const fnMayEnd = deferred()
    const hanging = manager({
      resolveActorLabel: (_a, ctx) =>
        ctx.read(async () => {
          fnOpen.resolve()
          await fnMayEnd.promise
          return 'tarde'
        }),
    })
    const trx1 = await db.transaction()
    const conn: object = await (trx1.knexClient as any).client.acquireConnection()
    const hungLog = hanging.log(hung, null, { trx: trx1, actor: actorRef('colgado') }).catch(() => {})
    let trx2: TransactionClientContract | undefined
    try {
      await fnOpen.promise
      await trx1.rollback()
      trx2 = await transactionOn(conn)
      const uuid = await insertAccount(trx2, 'Segunda Trx')
      const client2 = trx2
      await withinMs(
        (async () => {
          await manager({}).log(bare, null, { trx: client2, actor: actorRef(uuid) })
          await manager({ resolveActorLabel: () => 'un argumento' }).log(oneArg, null, {
            trx: client2,
            actor: actorRef(uuid),
          })
          await manager({ resolveActorLabel: (_a, ctx) => readDisplayName(ctx, uuid) }).log(withRead, null, {
            trx: client2,
            actor: actorRef(uuid),
          })
        })(),
        5000,
        'M-A segunda trx'
      )
      await trx2.commit()
    } finally {
      fnMayEnd.resolve()
      await hungLog
      if (trx2 && !trx2.isCompleted) await trx2.rollback()
      if (!trx1.isCompleted) await trx1.rollback()
    }
    assert.isNotNull(await auditRow(bare))
    assert.equal((await auditRow(oneArg))?.name, 'un argumento')
    assert.equal((await auditRow(withRead))?.name, 'Segunda Trx')
    assert.isNull(await auditRow(hung), 'la trx del `fn` colgado se revirtió')
  }).timeout(20_000)

  test('B-A: un `log` interior cuyo resolutor de un argumento escribe con la trx y cuyo store lanza sin SQL; `fn` lo atrapa y falla ⇒ el exterior LANZA E_AUDIT_LABEL_INTERLEAVED', async ({
    assert,
  }) => {
    const [outer, inner] = [uniqueEvent('ba-exterior'), uniqueEvent('ba-interior')]
    class ThrowingStore extends DatabaseAuditStore {
      async write(): Promise<void> {
        throw new Error('store interior caído (sin SQL)')
      }
    }
    const trx = await db.transaction()
    let outcome!: { ok: boolean; error?: unknown }
    let innerWrote = false
    try {
      const innerAudit = manager({
        store: new ThrowingStore(),
        resolveActorLabel: async () => {
          await insertAccount(trx, 'Escrita Por El Interior')
          innerWrote = true
          return 'interior'
        },
      })
      const audit = manager({
        resolveActorLabel: (_a, ctx) =>
          ctx.read(async (client) => {
            await innerAudit.log(inner, null, { trx: client, actor: actorRef('dentro') }).catch(() => {})
            await failingQuery(client!)
            return 'nunca'
          }),
      })
      outcome = await withinMs(
        audit.log(outer, null, { trx, actor: actorRef('fuera') }).then(
          () => ({ ok: true }),
          (error: unknown) => ({ ok: false, error })
        ),
        5000,
        'B-A'
      )
    } finally {
      if (!trx.isCompleted) await trx.rollback()
    }
    assert.isTrue(innerWrote, 'el resolutor interior escribió con la trx')
    assert.isFalse(outcome.ok, 'el ROLLBACK TO se llevó la escritura del resolutor interior: no puede callarse')
    assert.instanceOf(outcome.error, InterleavedActorLabelError)
  }).timeout(15_000)
})

/**
 * Corrección M-B (tercer reataque de E1): un store propio transaccional con
 * una trx que no es de Lucid/knex (sin `knexClient`) recibe la fila como en
 * 1.0.0; no hay turno que tomar. Un `ctx.read` sobre ella falla como
 * cualquier `read`: etiqueta `null` y el `log` sigue.
 */
test.group('resolveActorLabel · corrección M-B', () => {
  const opaqueTrx = () => ({}) as unknown as TransactionClientContract

  test('M-B: store propio transaccional + trx sin `knexClient` ⇒ `write()` y `log()` (sin resolutor y con resolutor de un argumento) entregan la fila al store', async ({
    assert,
  }) => {
    const store = new MemoryTxStore()
    const [viaWrite, bare, oneArg] = [uniqueEvent('mb-write'), uniqueEvent('mb-sin'), uniqueEvent('mb-uno')]
    await manager({ store }).write(entryFixture({ event: viaWrite }), { trx: opaqueTrx() })
    await manager({ store }).log(bare, null, { trx: opaqueTrx(), actor: actorRef('mb') })
    await manager({ store, resolveActorLabel: () => 'un argumento' }).log(oneArg, null, {
      trx: opaqueTrx(),
      actor: actorRef('mb'),
    })
    const byEvent = new Map(store.entries.map((entry) => [entry.event, entry]))
    assert.isTrue(byEvent.has(viaWrite))
    assert.isTrue(byEvent.has(bare))
    assert.equal(byEvent.get(oneArg)?.name, 'un argumento')
  })

  test('M-B: `ctx.read` sobre una trx sin `knexClient` falla como cualquier `read` (sin correr `fn`): etiqueta null y el `log` sigue, aunque el resolutor se trague el error', async ({
    assert,
  }) => {
    const store = new MemoryTxStore()
    const event = uniqueEvent('mb-read')
    let fnRan = false
    let readError: unknown
    await manager({
      store,
      resolveActorLabel: (_a, ctx) =>
        ctx
          .read(() => {
            fnRan = true
            return 'nunca'
          })
          .catch((error) => {
            readError = error
            return 'tragado'
          }),
    }).log(event, null, { trx: opaqueTrx(), actor: actorRef('mb') })
    assert.isFalse(fnRan)
    assert.instanceOf(readError, Error)
    assert.notInstanceOf(readError, TypeError, 'un error claro, no un TypeError opaco')
    const entry = store.entries.find((e) => e.event === event)
    assert.isDefined(entry, 'el log siguió')
    assert.isNull(entry!.name)
  })
})

/**
 * La ráfaga: tantas operaciones simultáneas como conexiones, cada una con su
 * trx abierta y registrando un evento cuyo resolutor lee por `ctx.read`. Si la
 * lectura fuera por el pool, se esperarían entre ellas hasta agotar el plazo
 * (`acquireConnectionTimeout`), y `#resolveLabel` se tragaría el error: la
 * etiqueta saldría `null`, con ~2 s de latencia. Va sobre su propia conexión
 * de fichero (WAL, pool 2), así que corre igual en todos los modos.
 */
test.group('resolveActorLabel · la ráfaga', () => {
  test('dos trx con el pool lleno: cada `log` resuelve el nombre en < 1 s y una lectura ajena entra en < 1 s', async ({
    assert,
  }) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-rafaga-'))
    const name = `rafaga_${randomUUID().slice(0, 8)}`
    db.manager.add(name, {
      client: 'better-sqlite3',
      connection: { filename: path.join(dir, 'rafaga.sqlite') },
      useNullAsDefault: true,
      pool: { min: 0, max: 2 },
      acquireConnectionTimeout: 2000,
    } as any)
    try {
      const conn = db.connection(name)
      await conn.rawQuery('PRAGMA journal_mode = WAL')
      await conn.schema.createTable('rafaga_users', (table) => {
        table.string('uuid').primary()
        table.string('name')
      })
      const users = [
        { uuid: randomUUID(), name: 'Primera' },
        { uuid: randomUUID(), name: 'Segunda' },
      ]
      await conn.table('rafaga_users').multiInsert(users)

      const store = new MemoryTxStore()
      const audit = manager({
        store,
        resolveActorLabel: (actor, ctx) =>
          ctx
            .read((client) =>
              (client ?? db.connection(name)).from('rafaga_users').where('uuid', (actor as any).uuid).first()
            )
            .then((row: any) => row?.name ?? null),
      })

      // Barrera: las dos trx tienen su conexión antes de registrar nada.
      const trxs = await Promise.all([conn.transaction(), conn.transaction()])

      const timed = async <T>(work: () => Promise<T>) => {
        const start = performance.now()
        const value = await work()
        return { value, ms: performance.now() - start }
      }

      // La lectura ajena no puede entrar mientras las dos trx retienen el
      // pool; si tarda el plazo entero, su error es un dato, no un crash.
      const outsider = timed(() => db.connection(name).from('rafaga_users').count('* as total')).catch(
        (error: unknown) => ({ value: error, ms: Number.POSITIVE_INFINITY })
      )
      const logs = trxs.map((trx, i) =>
        timed(async () => {
          try {
            await audit.log('rafaga.evento', null, { trx, actor: actorRef(users[i].uuid) })
            await trx.commit()
          } catch (error) {
            await trx.rollback().catch(() => {})
            throw error
          }
        })
      )

      const results = await Promise.all(logs)
      const outside = await outsider

      assert.sameMembers(
        store.entries.map((entry) => entry.name),
        ['Primera', 'Segunda'],
        'cada etiqueta se resolvió por su trx'
      )
      for (const { ms } of results) assert.isBelow(ms, 1000, 'cada log termina en < 1 s')
      assert.isBelow(outside.ms, 1000, 'la lectura ajena entra en cuanto las dos trx confirman')
    } finally {
      await db.manager.close(name, true)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }).timeout(20_000)
})
