/**
 * Arranque autónomo de AdonisJS + Lucid para los tests del PAQUETE.
 *
 * El store por defecto usa un modelo Lucid, que depende de un singleton del
 * contenedor — hace falta una app booteada, pero no un proyecto Adonis. Aquí se
 * monta lo mínimo sobre SQLite en memoria, de modo que la suite corra en CI sin
 * Postgres y sin la app anfitriona.
 *
 * Orden importante: `setApp()` ANTES de que se importe `services/db.js`, porque
 * ese módulo hace `await app.booted(...)` en su top-level.
 */

import { AppFactory } from '@adonisjs/core/factories/app'
import { setApp } from '@adonisjs/core/services/app'
import { LoggerFactory } from '@adonisjs/core/factories/logger'
import { Emitter } from '@adonisjs/core/events'
import { Database } from '@adonisjs/lucid/database'
import { BaseModel } from '@adonisjs/lucid/orm'

export async function bootApp(): Promise<Database> {
  const app = new AppFactory().create(new URL('../../', import.meta.url), () => {}) as any
  await app.init()
  setApp(app)

  const db = new Database(
    {
      connection: 'primary',
      connections: {
        primary: {
          client: 'better-sqlite3',
          connection: { filename: ':memory:' },
          useNullAsDefault: true,
          // SQLite en memoria vive dentro de UNA conexión: con pool > 1 cada
          // conexión vería su propia base vacía.
          pool: { min: 1, max: 1 },
        },
      },
    } as any,
    new LoggerFactory().create(),
    new Emitter(app) as any
  )

  app.container.singleton(Database, () => db)

  await app.boot()

  BaseModel.useAdapter(db.modelAdapter())

  return db
}
