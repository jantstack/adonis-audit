/**
 * Arranque autónomo de AdonisJS + Lucid para los tests del PAQUETE.
 *
 * El store por defecto usa un modelo Lucid, que depende de un singleton del
 * contenedor — hace falta una app booteada, pero no un proyecto Adonis. Aquí se
 * monta lo mínimo sobre el motor SQL que pida `TEST_DB`, de modo que la MISMA
 * suite corra en CI sin la app anfitriona:
 *
 *   TEST_DB=sqlite       (default) SQLite en memoria, pool 1/1: `npm test`
 *   TEST_DB=sqlite-file  SQLite en fichero (mkdtemp, WAL) con pool 2..5
 *   TEST_DB=pg           PostgreSQL vía TEST_PG_URL (default postgres://postgres:postgres@127.0.0.1:5432/audit_test)
 *   TEST_DB=mysql        MySQL vía TEST_MYSQL_URL (default mysql://root:root@127.0.0.1:3306/audit_test)
 *
 * Con PG/MySQL la base de la URL es solo el NOMBRE BASE: cada ejecución crea
 * `<nombre>_<sufijo aleatorio>` desde una conexión administrativa y la borra al
 * terminar (`teardown`). Nunca se toca una base existente del servidor.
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
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export type TestEngine = 'sqlite' | 'sqlite-file' | 'pg' | 'mysql'

const ENGINES: TestEngine[] = ['sqlite', 'sqlite-file', 'pg', 'mysql']

/** Motor pedido por `TEST_DB` (default `sqlite`); un valor desconocido es un error, no un default silencioso. */
export function testEngine(): TestEngine {
  const raw = process.env.TEST_DB ?? 'sqlite'
  if (!(ENGINES as string[]).includes(raw)) {
    throw new Error(`TEST_DB='${raw}' no es un motor de la suite (${ENGINES.join(' | ')})`)
  }
  return raw as TestEngine
}

export interface TestApp {
  db: Database
  engine: TestEngine
  /** Base creada para esta ejecución (PG/MySQL), el fichero (sqlite-file) o `:memory:`. */
  database: string
  /** Cierra el pool y destruye la base/fichero de esta ejecución. Idempotente. */
  teardown(): Promise<void>
}

const DEFAULT_URLS: Record<'pg' | 'mysql', string> = {
  pg: 'postgres://postgres:postgres@127.0.0.1:5432/audit_test',
  mysql: 'mysql://root:root@127.0.0.1:3306/audit_test',
}

function parseUrl(engine: 'pg' | 'mysql') {
  const variable = engine === 'pg' ? 'TEST_PG_URL' : 'TEST_MYSQL_URL'
  const url = new URL(process.env[variable] ?? DEFAULT_URLS[engine])
  const baseName = url.pathname.replace(/^\//, '') || 'audit_test'
  if (!/^[a-z_][a-z0-9_]*$/i.test(baseName)) {
    throw new Error(`${variable}: el nombre base '${baseName}' tiene que ser un identificador simple`)
  }
  return {
    host: url.hostname,
    port: Number(url.port || (engine === 'pg' ? 5432 : 3306)),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    baseName,
  }
}

function makeDatabase(app: any, connection: Record<string, unknown>): Database {
  return new Database(
    { connection: 'primary', connections: { primary: connection } } as any,
    new LoggerFactory().create(),
    new Emitter(app) as any
  )
}

/** Crea la base de esta ejecución desde una conexión administrativa. */
async function provisionServerDatabase(app: any, engine: 'pg' | 'mysql') {
  const { host, port, user, password, baseName } = parseUrl(engine)
  const database = `${baseName}_${randomBytes(4).toString('hex')}`
  const client = engine === 'pg' ? 'pg' : 'mysql2'
  const adminConnection =
    engine === 'pg' ? { host, port, user, password, database: 'postgres' } : { host, port, user, password }
  const runAdmin = async (sql: string) => {
    const admin = makeDatabase(app, { client, connection: adminConnection, pool: { min: 0, max: 1 } })
    try {
      await admin.rawQuery(sql)
    } finally {
      await admin.manager.closeAll()
    }
  }

  if (engine === 'pg') await runAdmin(`CREATE DATABASE "${database}"`)
  else await runAdmin(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4`)

  return {
    connection: {
      client,
      connection: { host, port, user, password, database },
      pool: { min: 2, max: 5 },
    },
    database,
    drop: async () => {
      if (engine === 'pg') await runAdmin(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
      else await runAdmin(`DROP DATABASE IF EXISTS \`${database}\``)
    },
  }
}

export async function bootApp(): Promise<TestApp> {
  const engine = testEngine()
  const app = new AppFactory().create(new URL('../../', import.meta.url), () => {}) as any
  await app.init()
  setApp(app)

  let connection: Record<string, unknown>
  let database: string
  let destroy: () => Promise<void> = async () => {}

  if (engine === 'sqlite') {
    database = ':memory:'
    connection = {
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
      // SQLite en memoria vive dentro de UNA conexión: con pool > 1 cada
      // conexión vería su propia base vacía.
      pool: { min: 1, max: 1 },
    }
  } else if (engine === 'sqlite-file') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-sqlite-'))
    database = path.join(dir, 'audit.sqlite')
    connection = {
      client: 'better-sqlite3',
      connection: { filename: database },
      useNullAsDefault: true,
      pool: { min: 2, max: 5 },
    }
    destroy = async () => fs.rmSync(dir, { recursive: true, force: true })
  } else {
    const provisioned = await provisionServerDatabase(app, engine)
    connection = provisioned.connection
    database = provisioned.database
    destroy = provisioned.drop
  }

  const db = makeDatabase(app, connection)
  app.container.singleton(Database, () => db)

  try {
    await app.boot()

    BaseModel.useAdapter(db.modelAdapter())

    if (engine === 'sqlite-file') {
      // WAL: lectores y un escritor a la vez sobre el fichero.
      await db.rawQuery('PRAGMA journal_mode = WAL')
    }
  } catch (error) {
    // La base ya está creada: si el arranque falla, nadie llamaría a `teardown`.
    await db.manager.closeAll().catch(() => {})
    await destroy().catch(() => {})
    throw error
  }

  let torn = false
  return {
    db,
    engine,
    database,
    teardown: async () => {
      if (torn) return
      torn = true
      await db.manager.closeAll()
      await destroy()
    },
  }
}
