import { test } from '@japa/runner'
import db from '@adonisjs/lucid/services/db'
import ActivityLog from '../src/models/activity_log.js'
import { AuditManager } from '../src/audit_manager.js'
import { DatabaseAuditStore } from '../src/stores/database_store.js'
import { setAuditManager, clearAuditManager } from '../src/manager_resolver.js'
import { TestAccount, TestDocument } from './helpers/models.js'

test.group('auditable() · auditable ⊆ serializable', (group) => {
  group.each.setup(async () => {
    setAuditManager(new AuditManager({ store: new DatabaseAuditStore() }))
    await ActivityLog.query().delete()
    await TestAccount.query().delete()
    await TestDocument.query().delete()
    return () => clearAuditManager()
  })

  /**
   * El test central del paquete.
   *
   * `password` lleva `serializeAs: null` y el modelo NO define `toLog()` — que
   * es justo lo que hará quien solo lea "ponle auditable() al modelo". Contra
   * el mixin anterior este test falla: su fallback leía `$attributes`, que es la
   * capa de persistencia y no consulta `serializeAs`.
   */
  test('un campo con serializeAs: null no llega al rastro al crear', async ({ assert }) => {
    await TestAccount.create({
      email: 'ada@example.com',
      displayName: 'Ada',
      password: 'hash-super-secreto',
      isActive: true,
    })

    const log = await ActivityLog.query().where('event', 'account.created').firstOrFail()

    assert.notProperty(log.current, 'password')
    assert.notInclude(JSON.stringify(log.current), 'hash-super-secreto')
    // ...y sigue auditando lo que sí es visible.
    assert.propertyVal(log.current, 'email', 'ada@example.com')
    assert.propertyVal(log.current, 'displayName', 'Ada')
  })

  /**
   * El caso peor, y el que el mixin anterior no cubría en absoluto: la ruta de
   * `updated` leía `$dirty`/`$attributes` sin pasar por `toLog()` ni por
   * ningún filtro equivalente. Un cambio de contraseña dejaba registrados el
   * hash viejo Y el nuevo, permanentemente, en una tabla con más lectores que
   * la original y que sobrevive al borrado de la cuenta.
   */
  test('un cambio de contraseña no deja ningún hash en el diff', async ({ assert }) => {
    const account = await TestAccount.create({
      email: 'ada@example.com',
      password: 'hash-viejo',
      isActive: true,
    })

    account.password = 'hash-nuevo'
    account.displayName = 'Ada L.'
    await account.save()

    const log = await ActivityLog.query().where('event', 'account.updated').firstOrFail()

    const dump = JSON.stringify({ current: log.current, previous: log.previous })
    assert.notInclude(dump, 'hash-viejo')
    assert.notInclude(dump, 'hash-nuevo')
    assert.notProperty(log.current, 'password')
    assert.notProperty(log.previous, 'password')

    // El campo no sensible del mismo save sí queda registrado: la protección
    // recorta lo justo, no apaga la auditoría.
    assert.propertyVal(log.current, 'displayName', 'Ada L.')
    assert.isNull(log.previous!.displayName)
  })

  /**
   * El test que aísla la regla que da nombre al paquete.
   *
   * `internalNotes` no es "password" ni acaba en "_token": ninguna lista de
   * nombres lo salva. Si no aparece en el rastro es exclusivamente porque el
   * snapshot se deriva de la capa de serialización.
   *
   * Sin este test, la regla `auditable ⊆ serializable` estaría SIN cubrir:
   * los tests de contraseña pasan igual con la sola redacción por nombre, así
   * que probaban la segunda red creyendo probar la primera.
   */
  test('serializeAs: null protege también un campo de nombre inocente', async ({ assert }) => {
    const account = await TestAccount.create({
      email: 'kay@example.com',
      password: 'x',
      internalNotes: 'evaluación interna confidencial',
      isActive: true,
    })

    const created = await ActivityLog.query().where('event', 'account.created').firstOrFail()
    assert.notProperty(created.current, 'internalNotes')
    assert.notInclude(JSON.stringify(created.current), 'confidencial')

    account.internalNotes = 'revisada al alza'
    account.displayName = 'Kay'
    await account.save()

    const updated = await ActivityLog.query().where('event', 'account.updated').firstOrFail()
    const dump = JSON.stringify({ current: updated.current, previous: updated.previous })
    assert.notInclude(dump, 'confidencial')
    assert.notInclude(dump, 'revisada al alza')
    assert.notProperty(updated.current, 'internalNotes')
    // El campo visible del mismo save sí queda.
    assert.propertyVal(updated.current, 'displayName', 'Kay')
  })

  test('un campo sensible SOLO por su nombre también se redacta', async ({ assert }) => {
    // `refreshToken` no lleva serializeAs: null — depende únicamente de la
    // segunda red, que es la que cubre la columna añadida seis meses después.
    const account = await TestAccount.create({
      email: 'grace@example.com',
      password: 'x',
      refreshToken: 'rt-secreto-inicial',
      isActive: true,
    })

    const created = await ActivityLog.query().where('event', 'account.created').firstOrFail()
    assert.notProperty(created.current, 'refreshToken')

    account.refreshToken = 'rt-rotado'
    await account.save()

    const updated = await ActivityLog.query().where('event', 'account.updated').first()
    // Solo cambió un campo redactado ⇒ no se genera una entrada vacía.
    assert.isNull(updated)
  })

  /**
   * El caso completo, de punta a punta, por el camino que pisa un consumidor
   * real: una columna `json` que nadie marcó como sensible —porque no lo es—
   * con un secreto dentro.
   *
   * Ni `serializeAs: null` (la columna debe salir por la API) ni la lista de
   * nombres (`settings` no es sospechoso) lo detienen. Solo lo detiene que la
   * redacción recorra en profundidad.
   */
  test('un secreto anidado en una columna JSON no llega al rastro', async ({ assert }) => {
    const account = await TestAccount.create({
      email: 'nested@example.com',
      password: 'x',
      isActive: true,
      settings: { theme: 'dark', api_key: 'sk-live-FUGA', nested: { client_secret: 'cs-FUGA' } },
    })

    const created = await ActivityLog.query().where('event', 'account.created').firstOrFail()
    assert.notInclude(JSON.stringify(created.current), 'FUGA')
    // Lo no sensible de la misma columna sobrevive: se recorta lo justo.
    assert.equal((created.current as any).settings.theme, 'dark')

    account.settings = { theme: 'light', api_key: 'sk-live-ROTADA' }
    await account.save()

    const updated = await ActivityLog.query().where('event', 'account.updated').firstOrFail()
    const dump = JSON.stringify({ current: updated.current, previous: updated.previous })
    assert.notInclude(dump, 'FUGA')
    assert.notInclude(dump, 'ROTADA')
    assert.equal((updated.current as any).settings.theme, 'light')
  })

  test('la redacción se aplica incluso sobre un toLog() explícito', async ({ assert }) => {
    await TestDocument.create({ title: 'Informe', body: 'contenido' })

    const log = await ActivityLog.query().where('event', 'doc.created').firstOrFail()

    assert.notProperty(log.current, 'api_key')
    assert.notInclude(JSON.stringify(log.current), 'sk-no-debe-aparecer')
    // El campo calculado del toLog() sí llega: dar forma sigue funcionando.
    assert.propertyVal(log.current, 'length', 9)
    assert.propertyVal(log.current, 'title', 'Informe')
  })

  test('deleted deja el estado previo y current nulo', async ({ assert }) => {
    const doc = await TestDocument.create({ title: 'Borrable', body: 'x' })
    await doc.delete()

    const log = await ActivityLog.query().where('event', 'doc.deleted').firstOrFail()

    assert.isNull(log.current)
    assert.propertyVal(log.previous, 'title', 'Borrable')
    assert.notProperty(log.previous, 'api_key')
  })

  test('el actor y la entidad quedan referenciados por su morph', async ({ assert }) => {
    setAuditManager(
      new AuditManager({
        store: new DatabaseAuditStore(),
        resolveActor: () => ({ type: 'test_accounts', uuid: 'actor-uuid' }),
        resolveActorLabel: () => 'Ada Lovelace',
      })
    )

    const doc = await TestDocument.create({ title: 'Con actor', body: null })

    const log = await ActivityLog.query().where('event', 'doc.created').firstOrFail()

    assert.equal(log.model_type, 'test_accounts')
    assert.equal(log.model_id, 'actor-uuid')
    assert.equal(log.name, 'Ada Lovelace')
    assert.equal(log.entity_type, 'test_documents')
    assert.equal(log.entity_id, doc.uuid)
  })

  test('un cambio que solo toca campos no auditables no genera ruido', async ({ assert }) => {
    const account = await TestAccount.create({
      email: 'noise@example.com',
      password: 'a',
      isActive: true,
    })
    await ActivityLog.query().delete()

    account.password = 'b'
    await account.save()

    assert.equal(await ActivityLog.query().count('* as total').then((r) => Number(r[0].$extras.total)), 0)
  })
})

test.group('auditable() · transacciones', (group) => {
  group.each.setup(async () => {
    setAuditManager(new AuditManager({ store: new DatabaseAuditStore() }))
    await ActivityLog.query().delete()
    await TestDocument.query().delete()
    return () => clearAuditManager()
  })

  /**
   * La garantía que un store no transaccional no puede dar, y por la que
   * `supportsTransactions` es parte del contrato: si el negocio revierte, su
   * rastro revierte con él. Un rastro de algo que no ocurrió es peor que no
   * tener rastro.
   */
  test('si la transacción revierte, el rastro revierte con ella', async ({ assert }) => {
    const trx = await db.transaction()
    const doc = new TestDocument()
    doc.title = 'Fantasma'
    doc.useTransaction(trx)
    await doc.save()

    await trx.rollback()

    assert.equal(
      await ActivityLog.query()
        .count('* as total')
        .then((r) => Number(r[0].$extras.total)),
      0
    )
    assert.isNull(await TestDocument.find(doc.uuid))
  })

  test('si la transacción confirma, el rastro queda', async ({ assert }) => {
    const trx = await db.transaction()
    const doc = new TestDocument()
    doc.title = 'Real'
    doc.useTransaction(trx)
    await doc.save()

    await trx.commit()

    const log = await ActivityLog.query().where('event', 'doc.created').firstOrFail()
    assert.equal(log.entity_id, doc.uuid)
  })
})
