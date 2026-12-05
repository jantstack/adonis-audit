/**
 * El esquema con el que corre la suite (tests/helpers/schema.ts) es un espejo
 * de la migración que `configure` publica en el proyecto consumidor. Un espejo
 * sin vigilancia se despista: este test compara ambos y falla si el stub gana
 * (o pierde) una columna que el harness no tiene.
 *
 * Sin él, la suite podría estar validando alegremente un esquema que ya nadie
 * instala — y los tests seguirían verdes mientras el paquete publicado escribe
 * contra una tabla distinta.
 */

import { test } from '@japa/runner'
import { readFile } from 'node:fs/promises'
import db from '@adonisjs/lucid/services/db'
import { testEngine } from './helpers/app.js'

/** Columnas declaradas en el stub, leídas del texto de la migración. */
async function parseStub(): Promise<{ table: string; columns: string[] }> {
  const source = await readFile(new URL('../stubs/migration.stub', import.meta.url), 'utf8')

  const tableName = source.match(/tableName\s*=\s*'(\w+)'/)?.[1]
  if (!tableName) throw new Error('el stub no declara tableName')

  const body = source.match(/createTable\(this\.tableName,\s*\(table\)\s*=>\s*\{([\s\S]*?)\n {4}\}\)/)?.[1]
  if (!body) throw new Error('no se pudo aislar el cuerpo de createTable en el stub')

  // Solo el PRIMER método de cada cadena declara la columna; lo que sigue
  // (.nullable(), .index()…) son modificadores. Se excluyen los que declaran
  // índices en vez de columnas.
  const columnRe = /^\s*table\s*(?:\r?\n\s*)?\.(?!unique|index|primary)\w+\('(\w+)'/gm
  const columns = [...body.matchAll(columnRe)].map(([, column]) => column)

  return { table: tableName, columns }
}

/**
 * Nombres de columna de una tabla, leídos como los expone CADA motor. En SQLite
 * sigue siendo `PRAGMA table_info`; en PG y MySQL no existe, y se va a
 * `information_schema` de la base en uso.
 */
async function tableColumns(table: string): Promise<string[]> {
  const engine = testEngine()
  if (engine === 'sqlite' || engine === 'sqlite-file') {
    const info = await db.rawQuery(`PRAGMA table_info('${table}')`)
    return (info as any[]).map((row) => row.name)
  }
  if (engine === 'pg') {
    const result = await db.rawQuery(
      `select column_name from information_schema.columns where table_schema = current_schema() and table_name = ?`,
      [table]
    )
    return (result.rows as any[]).map((row) => row.column_name)
  }
  const [rows] = await db.rawQuery(
    `select column_name as column_name from information_schema.columns where table_schema = database() and table_name = ?`,
    [table]
  )
  return (rows as any[]).map((row) => row.column_name)
}

test.group('la migración publicada y el esquema de la suite coinciden', () => {
  test('el stub declara la tabla del motor', async ({ assert }) => {
    const { table, columns } = await parseStub()
    assert.equal(table, 'activity_logs')
    assert.isNotEmpty(columns)
  })

  test('cada columna del stub existe en el esquema con el que se prueba', async ({ assert }) => {
    const { table, columns } = await parseStub()

    const actual = await tableColumns(table)

    assert.isNotEmpty(actual, `la tabla ${table} no existe en el harness`)
    assert.deepEqual(
      [...actual].sort(),
      [...columns].sort(),
      `el harness y el stub difieren en las columnas de ${table}`
    )
  })

  /**
   * El modelo declara columnas; la tabla las tiene. Si alguien añade un
   * `@column()` y olvida la migración, el fallo aparece aquí y no en el primer
   * INSERT de producción.
   */
  test('cada columna del modelo existe en la tabla', async ({ assert }) => {
    const { default: ActivityLog } = await import('../src/models/activity_log.js')

    const actual = await tableColumns('activity_logs')

    for (const [, column] of (ActivityLog as any).$columnsDefinitions) {
      assert.include(
        actual,
        column.columnName,
        `el modelo declara ${column.columnName} pero la tabla no lo tiene`
      )
    }
  })
})
