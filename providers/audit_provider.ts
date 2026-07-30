import type { ApplicationService } from '@adonisjs/core/types'
import { AuditManager } from '../src/audit_manager.js'
import { isAuditReader } from '../src/types.js'

declare module '@adonisjs/core/types' {
  export interface ContainerBindings {
    'audit.manager': AuditManager
  }
}

/**
 * Registra el motor de auditoría como singleton del contenedor, construido
 * desde `config/audit.ts` de la aplicación.
 *
 * Nótese lo que este provider NO hace: no sobreescribe ningún modelo global ni
 * parchea el estado de otro paquete. El modelo `ActivityLog` nace aquí con PK
 * uuid, así que el hack que hacía falta con la implementación anterior no tiene
 * dónde aparecer.
 */
export default class AuditProvider {
  constructor(protected app: ApplicationService) {}

  register() {
    this.app.container.singleton('audit.manager', async () => {
      const config = this.app.config.get('audit') as any
      if (!config) {
        throw new Error(
          'Falta config/audit.ts — ejecuta: node ace configure @jantstack/adonis-audit'
        )
      }
      return new AuditManager(config)
    })
  }

  async boot() {
    // Avisar al ARRANCAR, no en la primera petición de lectura. Un endpoint de
    // historial que descubre en producción que su store no sabe consultar es un
    // fallo que debió detectarse al desplegar.
    const manager = await this.app.container.make('audit.manager')
    if (!isAuditReader(manager.store)) {
      const logger = await this.app.container.make('logger')
      logger.warn(
        `[audit] el store '${manager.store.name}' no implementa AuditReader: ` +
          'el historial no podrá consultarse desde la aplicación.'
      )
    }
  }
}
