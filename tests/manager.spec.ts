/**
 * El motor: qué pasa cuando el store falla, cuándo se propaga y cuándo no.
 * La semántica de cada store la juzga contract.spec.ts; aquí se prueba el
 * borde entre el motor y sus dos tipos de destino.
 */

import { test } from '@japa/runner'
import db from '@adonisjs/lucid/services/db'
import ActivityLog from '../src/models/activity_log.js'
import { AuditManager } from '../src/audit_manager.js'
import { DatabaseAuditStore } from '../src/stores/database_store.js'
import { NullAuditStore } from '../src/stores/null_store.js'
import { StdoutAuditSink } from '../src/sinks/stdout_sink.js'
import { NonTransactionalStoreError } from '../src/errors.js'
import { entryFixture } from '../src/testing/contract.js'
import type { AuditEntry, AuditSink, AuditStore } from '../src/types.js'

class RecordingSink implements AuditSink {
  readonly name = 'recording'
  readonly seen: AuditEntry[] = []
  emit(entry: AuditEntry): void {
    this.seen.push(entry)
  }
}

class ExplodingSink implements AuditSink {
  readonly name = 'exploding'
  emit(): void {
    throw new Error('el colector está caído')
  }
}

class ExplodingStore implements AuditStore {
  readonly name = 'exploding'
  readonly supportsTransactions = true
  async write(): Promise<void> {
    throw new Error('la base de datos está caída')
  }
}

/** Store honesto que NO sabe de transacciones: el caso que el contrato protege. */
class FileLikeStore implements AuditStore {
  readonly name = 'file-like'
  readonly supportsTransactions = false
  async write(): Promise<void> {}
}

test.group('AuditManager · asimetría store/sink', (group) => {
  group.each.setup(async () => {
    await ActivityLog.query().delete()
  })

  test('el fallo del store PROPAGA: un rastro que no se escribió no se calla', async ({
    assert,
  }) => {
    const manager = new AuditManager({ store: new ExplodingStore() })
    await assert.rejects(() => manager.write(entryFixture()), 'la base de datos está caída')
  })

  test('el fallo de un sink NO propaga: un colector caído no tumba un login', async ({
    assert,
  }) => {
    const manager = new AuditManager({
      store: new DatabaseAuditStore(),
      sinks: [new ExplodingSink()],
    })

    await assert.doesNotReject(() => manager.write(entryFixture({ event: 'sink.resiliente' })))

    // Y lo importante: la verdad quedó guardada pese al sink roto.
    const stored = await ActivityLog.query().where('event', 'sink.resiliente').first()
    assert.isNotNull(stored)
  })

  test('un sink roto no impide que los demás reciban', async ({ assert }) => {
    const recording = new RecordingSink()
    const manager = new AuditManager({
      store: new NullAuditStore(),
      sinks: [new ExplodingSink(), recording],
    })

    await manager.write(entryFixture({ event: 'fanout' }))

    assert.lengthOf(recording.seen, 1)
    assert.equal(recording.seen[0].event, 'fanout')
  })

  test('los sinks reciben la MISMA entrada ya redactada que el store', async ({ assert }) => {
    const recording = new RecordingSink()
    const manager = new AuditManager({
      store: new NullAuditStore(),
      sinks: [recording],
    })

    await manager.write(
      entryFixture({ current: { title: 'x', api_key: 'sk-secreto' } })
    )

    // Si el sink recibiera la entrada cruda, la redacción sería inútil: basta
    // un destino sin filtrar para que el secreto salga del sistema.
    assert.notProperty(recording.seen[0].current, 'api_key')
    assert.propertyVal(recording.seen[0].current, 'title', 'x')
  })
})

test.group('ActivityLog · el rastro es de solo-inserción', (group) => {
  group.each.setup(async () => {
    await ActivityLog.query().delete()
  })

  test('no se puede reescribir una entrada ya guardada', async ({ assert }) => {
    const manager = new AuditManager({ store: new DatabaseAuditStore() })
    await manager.write(entryFixture({ event: 'inmutable.test' }))

    const row = await ActivityLog.query().where('event', 'inmutable.test').firstOrFail()
    row.description = 'historia reescrita'

    await assert.rejects(() => row.save(), /solo-inserción/)

    // Y en disco sigue lo original.
    const fresh = await ActivityLog.findOrFail(row.uuid)
    assert.equal(fresh.description, 'Entrada de contrato')
  })

  test('no se puede borrar una entrada ya guardada', async ({ assert }) => {
    const manager = new AuditManager({ store: new DatabaseAuditStore() })
    await manager.write(entryFixture({ event: 'inmutable.delete' }))

    const row = await ActivityLog.query().where('event', 'inmutable.delete').firstOrFail()
    await assert.rejects(() => row.delete(), /solo-inserción/)

    assert.isNotNull(await ActivityLog.find(row.uuid))
  })

  /**
   * El límite honesto de esta defensa: el query builder no dispara hooks de
   * modelo. Se documenta con un test para que nadie confunda "resistencia
   * dentro de la app" con "garantía" — esa se consigue revocando UPDATE y
   * DELETE al rol de la aplicación en la base de datos.
   */
  test('el query builder SÍ puede borrar: la garantía real es de la base de datos', async ({
    assert,
  }) => {
    const manager = new AuditManager({ store: new DatabaseAuditStore() })
    await manager.write(entryFixture({ event: 'purga' }))

    await ActivityLog.query().where('event', 'purga').delete()

    assert.equal(
      await ActivityLog.query()
        .where('event', 'purga')
        .count('* as total')
        .then((r) => Number(r[0].$extras.total)),
      0
    )
  })
})

test.group('AuditManager · transaccionalidad', (group) => {
  group.each.setup(async () => {
    await ActivityLog.query().delete()
  })

  test('pasar trx a un store no transaccional LANZA en vez de ignorarla', async ({ assert }) => {
    const manager = new AuditManager({ store: new FileLikeStore() })
    const trx = await db.transaction()

    try {
      await assert.rejects(
        () => manager.write(entryFixture(), { trx }),
        /no participa de transacciones/
      )
    } finally {
      await trx.rollback()
    }
  })

  test('el error de store no transaccional lleva su código', async ({ assert }) => {
    const manager = new AuditManager({ store: new FileLikeStore() })
    const trx = await db.transaction()

    try {
      await manager.write(entryFixture(), { trx })
      assert.fail('debió lanzar')
    } catch (error: any) {
      assert.instanceOf(error, NonTransactionalStoreError)
      assert.equal(error.code, 'E_AUDIT_STORE_NOT_TRANSACTIONAL')
    } finally {
      await trx.rollback()
    }
  })

  test('sin transacción, el mismo store escribe sin protestar', async ({ assert }) => {
    const manager = new AuditManager({ store: new FileLikeStore() })
    await assert.doesNotReject(() => manager.write(entryFixture()))
  })
})

test.group('AuditManager · interruptor y redacción', (group) => {
  group.each.setup(async () => {
    await ActivityLog.query().delete()
  })

  test('enabled: false convierte cada escritura en un no-op', async ({ assert }) => {
    const recording = new RecordingSink()
    const manager = new AuditManager({
      store: new DatabaseAuditStore(),
      sinks: [recording],
      enabled: false,
    })

    await manager.write(entryFixture())

    assert.lengthOf(recording.seen, 0)
    assert.equal(
      await ActivityLog.query()
        .count('* as total')
        .then((r) => Number(r[0].$extras.total)),
      0
    )
  })

  test('una entrada construida a mano también pasa por la redacción', async ({ assert }) => {
    const manager = new AuditManager({ store: new DatabaseAuditStore() })

    // Por aquí entra el código de servicio que usa `activity()` directamente:
    // nadie ha filtrado esto antes, así que el motor es la última oportunidad.
    await manager.write(
      entryFixture({
        event: 'manual',
        current: { visible: 'ok', password: 'no-debe-quedar' },
      })
    )

    const stored = await ActivityLog.query().where('event', 'manual').firstOrFail()
    assert.notProperty(stored.current, 'password')
    assert.propertyVal(stored.current, 'visible', 'ok')
  })

  test('las reglas de redacción configuradas se suman a las de serie', async ({ assert }) => {
    const manager = new AuditManager({
      store: new DatabaseAuditStore(),
      redact: ['salaryBand', /^interno_/],
    })

    await manager.write(
      entryFixture({
        event: 'redact.extra',
        current: { nombre: 'Ada', salaryBand: 'L7', interno_score: 9, publico: true },
      })
    )

    const stored = await ActivityLog.query().where('event', 'redact.extra').firstOrFail()
    assert.notProperty(stored.current, 'salaryBand')
    assert.notProperty(stored.current, 'interno_score')
    assert.propertyVal(stored.current, 'nombre', 'Ada')
    assert.propertyVal(stored.current, 'publico', true)
  })

  test('el sink de stdout emite una línea JSON por entrada', async ({ assert }) => {
    const lines: string[] = []
    const sink = new StdoutAuditSink({ write: (chunk: string) => lines.push(chunk) } as any)
    const manager = new AuditManager({ store: new NullAuditStore(), sinks: [sink] })

    await manager.write(entryFixture({ event: 'stdout.test' }))

    assert.lengthOf(lines, 1)
    assert.isTrue(lines[0].endsWith('\n'))
    const parsed = JSON.parse(lines[0])
    assert.equal(parsed.type, 'audit')
    assert.equal(parsed.event, 'stdout.test')
  })
})
