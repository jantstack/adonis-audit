import type { AuditManager } from './audit_manager.js'

/**
 * Cómo llega el motor a los hooks estáticos de Lucid.
 *
 * `auditable()` decora métodos estáticos de una clase: no hay constructor donde
 * inyectar nada ni contexto de petición del que tirar. La única vía real es
 * resolver del contenedor en el momento del hook. Se aísla aquí, en un módulo
 * de cuatro líneas, para que el acoplamiento al contenedor sea UN punto
 * identificable y sustituible en tests, en vez de estar disperso por el mixin.
 */

let override: AuditManager | null | undefined

/**
 * Fija el motor a mano, sin contenedor.
 *
 * Para tests del propio paquete y para consumidores que quieran montar el
 * motor por su cuenta. `null` desactiva el mixin explícitamente.
 */
export function setAuditManager(manager: AuditManager | null): void {
  override = manager
}

/** Vuelve a la resolución por contenedor. */
export function clearAuditManager(): void {
  override = undefined
}

let warned = false

export async function resolveAuditManager(): Promise<AuditManager | null> {
  if (override !== undefined) return override

  try {
    const { default: app } = await import('@adonisjs/core/services/app')
    return await app.container.make('audit.manager' as any)
  } catch (error) {
    // No romper el `save()` del negocio porque la auditoría no esté cableada.
    // Pero tampoco callarse: perder el rastro en silencio es peor que un save
    // que falla, porque no se descubre hasta que alguien lo necesita.
    if (!warned) {
      warned = true
      console.warn(
        '[audit] el motor no está registrado en el contenedor ("audit.manager"): ' +
          'los modelos con auditable() NO están dejando rastro. ' +
          `Revisa el provider del paquete en adonisrc.ts. (${(error as Error).message})`
      )
    }
    return null
  }
}
