import type { Database } from '@adonisjs/lucid/database'

/**
 * Espejo de `stubs/migration.stub` más las tablas de los modelos de prueba.
 *
 * El espejo y el stub no pueden derivar: `tests/migration_stub.spec.ts` parsea
 * el stub y compara sus columnas contra el `PRAGMA table_info` de esta tabla.
 * Sin ese test, una columna añadida al stub y no aquí (o al revés) haría que la
 * suite valide una tabla que no es la que se publica.
 *
 * Ojo con memoizar el schema builder: reutilizar el mismo objeto entre tablas
 * reejecuta las sentencias acumuladas ("index already exists"). De ahí que
 * `schema()` devuelva uno nuevo en cada llamada.
 */
export async function createAuditSchema(db: Database): Promise<void> {
  const schema = () => db.connection().schema

  await schema().createTableIfNotExists('activity_logs', (table) => {
    table.uuid('uuid').primary().notNullable()

    table.string('name').nullable().index()
    table.text('description').nullable()
    table.string('model_type').nullable()
    table.string('model_id').nullable()
    table.string('event').nullable()
    table.string('entity_type').nullable()
    table.string('entity_id').nullable()
    table.json('current').nullable()
    table.json('previous').nullable()
    table.string('batch_id').nullable().index()

    table.index(['model_type', 'model_id'])
    table.index(['entity_type', 'entity_id'])
    table.index(['event'])

    table.timestamp('created_at')
    table.timestamp('updated_at')
  })

  // --- Tablas de los modelos de prueba (ver tests/helpers/models.ts) ---

  await schema().createTableIfNotExists('test_accounts', (table) => {
    table.uuid('uuid').primary().notNullable()
    table.string('email').notNullable()
    table.string('display_name').nullable()
    // El campo cuya protección se está probando: oculto en la API por
    // `serializeAs: null`, y por tanto tampoco auditable.
    table.string('password').notNullable()
    // Oculto por `serializeAs: null` pero con nombre PERFECTAMENTE inocente:
    // la lista de redacción no lo salva. Es el único campo que aísla la regla
    // `auditable ⊆ serializable`.
    table.string('internal_notes').nullable()
    table.string('refresh_token').nullable()
    // Columna json legítimamente serializable: el campo NO es secreto, así que
    // nadie le pone serializeAs: null, y su nombre no casa con ninguna regla.
    // Es donde un secreto anidado atraviesa las dos redes si redact no recorre.
    table.json('settings').nullable()
    table.boolean('is_active').notNullable().defaultTo(true)
    table.timestamp('created_at')
    table.timestamp('updated_at')
  })

  await schema().createTableIfNotExists('test_documents', (table) => {
    table.uuid('uuid').primary().notNullable()
    table.string('title').notNullable()
    table.string('body').nullable()
    table.timestamp('created_at')
    table.timestamp('updated_at')
  })
}

/** Vacía las tablas entre tests sin recrear el esquema. */
export async function truncateAll(db: Database): Promise<void> {
  for (const table of ['activity_logs', 'test_accounts', 'test_documents']) {
    await db.connection().from(table).delete()
  }
}
