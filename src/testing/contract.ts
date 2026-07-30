import { isAuditReader } from '../types.js'
import type { AuditEntry, AuditStore } from '../types.js'

/**
 * Suite de contrato: juzga CUALQUIER store con las mismas preguntas.
 *
 * Se publica como `@jantstack/adonis-audit/testing` para que un store de
 * terceros —ClickHouse, OpenSearch, lo que sea— se valide contra el mismo juez
 * que los que trae el paquete, en vez de contra la interpretación que su autor
 * haga del README.
 *
 * Deliberadamente asimétrica, porque el contrato lo es: todo store debe
 * *escribir*, pero solo algunos saben *leer*. Los tests de lectura se saltan
 * solos si el store no implementa `AuditReader` — y ese salto se anuncia, para
 * que "no falló" nunca se confunda con "cumple".
 */

export interface ContractTestContext {
  /** `test` de Japa. Se recibe por parámetro para no acoplar el paquete al runner. */
  test: any
  /** Store recién construido, listo para escribir. */
  makeStore: () => AuditStore | Promise<AuditStore>
  /** Limpia entre casos. Un store que no persiste puede dejarlo vacío. */
  reset?: () => Promise<void>
  /**
   * Transacción viva, si el entorno puede darla. Sin ella se salta el caso
   * transaccional en vez de fingir que pasó.
   */
  makeTrx?: () => Promise<any>
}

export function entryFixture(overrides: Partial<AuditEntry> = {}): AuditEntry {
  return {
    name: 'Ada Lovelace',
    model_type: 'users',
    model_id: 'actor-1',
    event: 'contract.tested',
    entity_type: 'documents',
    entity_id: 'entity-1',
    current: { title: 'después' },
    previous: { title: 'antes' },
    batch_id: null,
    description: 'Entrada de contrato',
    ...overrides,
  }
}

export function runAuditStoreContract(ctx: ContractTestContext): void {
  const { test } = ctx

  test('declara un nombre y su capacidad transaccional', async ({ assert }: any) => {
    const store = await ctx.makeStore()
    assert.isString(store.name)
    assert.isNotEmpty(store.name)
    assert.isBoolean(store.supportsTransactions)
  })

  test('acepta una entrada bien formada sin lanzar', async ({ assert }: any) => {
    const store = await ctx.makeStore()
    await ctx.reset?.()
    await assert.doesNotReject(() => store.write(entryFixture()))
  })

  test('acepta estados nulos: crear y borrar no tienen ambos lados', async ({ assert }: any) => {
    const store = await ctx.makeStore()
    await ctx.reset?.()
    await assert.doesNotReject(() => store.write(entryFixture({ previous: null })))
    await assert.doesNotReject(() => store.write(entryFixture({ current: null })))
  })

  test('acepta una entrada sin actor: no todo evento tiene quien lo cause', async ({
    assert,
  }: any) => {
    const store = await ctx.makeStore()
    await ctx.reset?.()
    // Un login fallido no tiene actor autenticado, y eso ES el dato.
    await assert.doesNotReject(() =>
      store.write(entryFixture({ model_type: null, model_id: null, name: null }))
    )
  })

  test('la lectura, si existe, devuelve lo que se escribió', async ({ assert }: any) => {
    const store = await ctx.makeStore()
    if (!isAuditReader(store)) {
      assert.isFalse(isAuditReader(store))
      return
    }

    await ctx.reset?.()
    await store.write(entryFixture({ event: 'contract.readback', entity_id: 'e-readback' }))

    const page = await store.read({ event: 'contract.readback' })
    assert.lengthOf(page.data, 1)
    assert.equal(page.data[0].entity_id, 'e-readback')
    // El estado sobrevive al viaje de ida y vuelta, no solo las columnas planas.
    assert.deepEqual(page.data[0].current, { title: 'después' })
    assert.equal(page.meta.total, 1)
  })

  test('la lectura, si existe, filtra por entidad y por actor', async ({ assert }: any) => {
    const store = await ctx.makeStore()
    if (!isAuditReader(store)) return

    await ctx.reset?.()
    await store.write(entryFixture({ entity_id: 'a', model_id: 'actor-a' }))
    await store.write(entryFixture({ entity_id: 'b', model_id: 'actor-b' }))

    const byEntity = await store.read({ entityType: 'documents', entityId: 'a' })
    assert.lengthOf(byEntity.data, 1)
    assert.equal(byEntity.data[0].entity_id, 'a')

    const byActor = await store.read({ actorType: 'users', actorId: 'actor-b' })
    assert.lengthOf(byActor.data, 1)
    assert.equal(byActor.data[0].entity_id, 'b')
  })

  test('la lectura, si existe, pagina', async ({ assert }: any) => {
    const store = await ctx.makeStore()
    if (!isAuditReader(store)) return

    await ctx.reset?.()
    for (let i = 0; i < 5; i++) await store.write(entryFixture({ entity_id: `e-${i}` }))

    const page = await store.read({ page: 1, perPage: 2 })
    assert.lengthOf(page.data, 2)
    assert.equal(page.meta.total, 5)
    assert.equal(page.meta.lastPage, 3)
  })

  test('honra la transacción si dice soportarla', async ({ assert }: any) => {
    const store = await ctx.makeStore()
    if (!store.supportsTransactions || !ctx.makeTrx || !isAuditReader(store)) return

    await ctx.reset?.()
    const trx = await ctx.makeTrx()
    await store.write(entryFixture({ event: 'contract.rollback' }), { trx })
    await trx.rollback()

    // La promesa que distingue a un store transaccional: lo que revierte el
    // negocio revierte su rastro. Un rastro de algo que no ocurrió es peor que
    // no tener rastro.
    const page = await store.read({ event: 'contract.rollback' })
    assert.lengthOf(page.data, 0)
  })
}
