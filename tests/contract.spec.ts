/**
 * El mismo juez, dos stores.
 *
 * `database` responde a todo; `null` solo a la mitad y lo declara. Que ambos
 * pasen la MISMA suite es lo que demuestra que el contrato es real y no una
 * descripción de la implementación con la base de datos dentro.
 */

import { test } from '@japa/runner'
import db from '@adonisjs/lucid/services/db'
import ActivityLog from '../src/models/activity_log.js'
import { DatabaseAuditStore } from '../src/stores/database_store.js'
import { NullAuditStore } from '../src/stores/null_store.js'
import { runAuditStoreContract } from '../src/testing/contract.js'

test.group('contrato · store database', () => {
  runAuditStoreContract({
    test,
    makeStore: () => new DatabaseAuditStore(),
    reset: async () => {
      await ActivityLog.query().delete()
    },
    makeTrx: () => db.transaction(),
  })
})

test.group('contrato · store null', () => {
  runAuditStoreContract({
    test,
    makeStore: () => new NullAuditStore(),
  })
})
