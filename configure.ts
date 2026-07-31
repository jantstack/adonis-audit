import type Configure from '@adonisjs/core/commands/configure'
import { stubsRoot } from './stubs/main.js'

/**
 * `node ace configure @jantstack/adonis-audit`
 *
 * Registra el provider y publica en el proyecto lo que es suyo: la migración de
 * `activity_logs` y el config del motor.
 */
export async function configure(command: Configure) {
  const codemods = await command.createCodemods()

  await codemods.updateRcFile((rcFile: any) => {
    rcFile.addProvider('@jantstack/adonis-audit/audit_provider')
  })

  // Sin este middleware el AsyncLocalStorage nunca se puebla y los eventos
  // quedan sin actor EN SILENCIO, que es la peor forma de fallar aquí.
  await codemods.registerMiddleware('router', [
    { path: '@jantstack/adonis-audit/audit_context_middleware' },
  ])

  await codemods.makeUsingStub(stubsRoot, 'config/audit.stub', {})

  await codemods.makeUsingStub(stubsRoot, 'migration.stub', {
    migration: {
      folder: 'database/migrations',
      fileName: `${new Date().getTime()}_create_activity_logs_table.ts`,
    },
  })

  command.logger.success('Auditoría configurada.')
  command.logger.info('Siguiente paso: node ace migration:run')
}
