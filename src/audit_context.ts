import { AsyncLocalStorage } from 'node:async_hooks'
import type { HttpContext } from '@adonisjs/core/http'

/**
 * Store que viaja con el flujo async de una petición.
 *
 * Guarda la REFERENCIA al contexto, no el actor ya resuelto, para que la
 * resolución sea perezosa: cuando un hook de Lucid se dispara, `ctx.auth.user`
 * ya está poblado, cosa que no se puede garantizar en el middleware.
 */
export interface AuditContextStore {
  ctx: HttpContext
}

const storage = new AsyncLocalStorage<AuditContextStore>()

/**
 * AsyncLocalStorage propio del paquete, no el global de Adonis.
 *
 * Acotarlo mantiene contenidos tanto su coste como su radio de impacto.
 *
 * Anti-fuga: el contexto vive SOLO dentro del store por petición y nunca se
 * cachea en estado de módulo. Cachearlo atribuiría acciones al actor de otra
 * petición concurrente — un error de auditoría silencioso y prácticamente
 * imposible de detectar después.
 */
export const AuditContext = {
  run<T>(store: AuditContextStore, callback: () => T): T {
    return storage.run(store, callback)
  },

  current(): AuditContextStore | undefined {
    return storage.getStore()
  },
}
