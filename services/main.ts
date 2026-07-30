import app from '@adonisjs/core/services/app'
import type { AuditManager } from '../src/audit_manager.js'

/**
 * Singleton del motor, resuelto del contenedor cuando la app ha booteado.
 *
 *   import audit from '@jantstack/adonis-audit/services/main'
 *   await audit.log('org.archived', organization, { previous: { archived: false } })
 */
let audit: AuditManager

await app.booted(async () => {
  audit = await app.container.make('audit.manager')
})

export { audit as default }
