/**
 * La API fluida. Lo que se prueba aquí es su semántica de construcción — que
 * lo persistido acabe siendo lo que el llamante pidió — no la escritura, que
 * ya juzga contract.spec.ts.
 */

import { test } from '@japa/runner'
import { AuditManager } from '../src/audit_manager.js'
import { NullAuditStore } from '../src/stores/null_store.js'
import { MissingMorphNameError } from '../src/errors.js'
import type { AuditableModel } from '../src/types.js'

function makeManager() {
  return new AuditManager({ store: new NullAuditStore() })
}

/** Doble mínimo: lo justo que el contrato pide de una entidad. */
function fakeEntity(morph: string, id: string, toLog?: () => Record<string, any>): AuditableModel {
  const entity: any = { getModelId: () => id, __morphMapName: morph }
  if (toLog) entity.toLog = toLog
  return entity
}

test.group('ActivityBuilder', () => {
  test('on() con una instancia rellena el estado actual desde toLog()', ({ assert }) => {
    const entry = makeManager()
      .activity()
      .making('doc.created')
      .on(fakeEntity('documents', 'doc-1', () => ({ title: 'Informe' })))
      .entry()

    assert.equal(entry.entity_type, 'documents')
    assert.equal(entry.entity_id, 'doc-1')
    assert.deepEqual(entry.current, { title: 'Informe' })
  })

  test('havingCurrent() posterior sustituye el snapshot automático', ({ assert }) => {
    const entry = makeManager()
      .activity()
      .on(fakeEntity('documents', 'doc-1', () => ({ title: 'auto' })))
      .havingCurrent({ title: 'explícito' })
      .entry()

    assert.deepEqual(entry.current, { title: 'explícito' })
  })

  test('havingCurrent(null) fuerza vacío: es lo que distingue un borrado', ({ assert }) => {
    const entry = makeManager()
      .activity()
      .on(fakeEntity('documents', 'doc-1', () => ({ title: 'auto' })))
      .havingCurrent(null)
      .entry()

    assert.isNull(entry.current)
  })

  test('la ref ligera evita cargar el modelo', ({ assert }) => {
    const entry = makeManager()
      .activity()
      .by('users', 'u-1')
      .on('documents', 'd-1')
      .entry()

    assert.equal(entry.model_type, 'users')
    assert.equal(entry.model_id, 'u-1')
    assert.equal(entry.entity_type, 'documents')
    assert.equal(entry.entity_id, 'd-1')
    // Sin instancia no hay toLog(), así que no se inventa un estado.
    assert.isNull(entry.current)
  })

  test('un morph en string sin id es un error de programación, no un log a medias', ({
    assert,
  }) => {
    assert.throws(() => makeManager().activity().by('users'), /hace falta también el id/)
    assert.throws(() => makeManager().activity().on('documents'), /hace falta también el id/)
  })

  test('una instancia sin @MorphMap falla con un error que dice qué falta', ({ assert }) => {
    const sinMorph: any = { getModelId: () => 'x' }
    assert.throws(() => makeManager().activity().on(sinMorph), MissingMorphNameError)
  })

  test('sin descripción explícita, el nombre del evento hace de descripción', async ({
    assert,
  }) => {
    const entry = makeManager().activity().making('org.archived').entry()
    assert.equal(entry.description, 'org.archived')
  })

  test('groupedBy() etiqueta la tanda', ({ assert }) => {
    const entry = makeManager().activity().making('x').groupedBy('batch-7').entry()
    assert.equal(entry.batch_id, 'batch-7')
  })
})

test.group('AuditManager.log()', () => {
  test('resuelve el actor por configuración cuando no se pasa', async ({ assert }) => {
    const seen: any[] = []
    const manager = new AuditManager({
      store: { name: 'spy', supportsTransactions: true, write: async (e) => void seen.push(e) },
      resolveActor: () => ({ type: 'users', uuid: 'auto-1' }),
    })

    await manager.log('auth.login')

    assert.equal(seen[0].model_type, 'users')
    assert.equal(seen[0].model_id, 'auto-1')
  })

  test('actor: null explícito desactiva la resolución automática', async ({ assert }) => {
    const seen: any[] = []
    const manager = new AuditManager({
      store: { name: 'spy', supportsTransactions: true, write: async (e) => void seen.push(e) },
      resolveActor: () => ({ type: 'users', uuid: 'auto-1' }),
    })

    // Un login fallido no tiene actor autenticado, y eso ES el dato: no debe
    // atribuirse a quien resulte estar en el contexto.
    await manager.log('auth.login_failed', null, { actor: null })

    assert.isNull(seen[0].model_type)
    assert.isNull(seen[0].model_id)
  })

  test('un resolveActorLabel que revienta no impide registrar el evento', async ({ assert }) => {
    const seen: any[] = []
    const manager = new AuditManager({
      store: { name: 'spy', supportsTransactions: true, write: async (e) => void seen.push(e) },
      resolveActor: () => ({ type: 'users', uuid: 'u-1' }),
      resolveActorLabel: () => {
        throw new Error('la base de datos de usuarios no responde')
      },
    })

    await manager.log('auth.login')

    // Un nombre bonito no vale romper el registro del evento.
    assert.lengthOf(seen, 1)
    assert.isNull(seen[0].name)
    assert.equal(seen[0].model_id, 'u-1')
  })
})
