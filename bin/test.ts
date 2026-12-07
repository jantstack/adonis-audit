/**
 * Entrypoint de la suite del paquete.
 *
 * Corre sin proyecto Adonis. El motor SQL lo elige `TEST_DB` (ver
 * tests/helpers/app.ts): SQLite en memoria por defecto, `sqlite-file`, `pg` o
 * `mysql` (base aislada por ejecución, borrada al final).
 *
 *   npm test
 *   npm run test:sqlite-file  ·  npm run test:pg  ·  npm run test:mysql
 */

import { assert } from '@japa/assert'
import { configure, processCLIArgs, run } from '@japa/runner'
import { rmSync } from 'node:fs'
import { dirname } from 'node:path'
import { bootApp } from '../tests/helpers/app.js'
import type { TestApp } from '../tests/helpers/app.js'
import { createAuditSchema } from '../tests/helpers/schema.js'

processCLIArgs(process.argv.slice(2))

let app: TestApp | undefined

configure({
  files: ['tests/**/*.spec.ts'],
  plugins: [assert()],
  setup: [
    async () => {
      app = await bootApp()
      console.log(`[suite] motor SQL: ${app.engine} (${app.database})`)
      await createAuditSchema(app.db)
    },
  ],
  // Sin esto el pool mantiene vivo el event loop y el proceso no termina
  // nunca: la suite pasa, pero el job de CI se queda colgado. Y la base de
  // esta ejecución (PG/MySQL/fichero) se destruye aquí.
  teardown: [async () => app?.teardown()],
})

// Si un caso se queda esperando una promesa que nunca se resuelve y no queda
// ningún timer vivo, Node vacía el event loop y sale con código 0 SIN el
// resumen de Japa: un cuelgue se leería como verde. Aquí se convierte en rojo.
let finished = false
process.on('exit', (code) => {
  if (!finished && code === 0) {
    process.stderr.write('\n[suite] el proceso salió sin que la suite terminara (¿un caso colgado?): rojo.\n')
    process.exitCode = 1
    // Aquí solo vale trabajo síncrono: el fichero de sqlite-file sí se puede
    // borrar; una base PG/MySQL quedaría huérfana (se avisa).
    if (app?.engine === 'sqlite-file') rmSync(dirname(app.database), { recursive: true, force: true })
    else if (app && app.engine !== 'sqlite') process.stderr.write(`[suite] base sin borrar: ${app.database}\n`)
  }
})

// El teardown de Japa no llega a correr si un .spec.ts falla al importarse.
run().finally(async () => {
  finished = true
  await app?.teardown()
})
