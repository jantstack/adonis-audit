import type { AuditEntry, AuditStore } from '../types.js'

/**
 * Store que descarta todo.
 *
 * No es relleno para inflar la lista de drivers: es lo que demuestra que el
 * motor no quedó acoplado a Lucid por accidente. Si la suite de contrato pasa
 * contra este store, el contrato es real; si no pasa, el "contrato" era la
 * implementación de la base de datos con otro nombre.
 *
 * Uso práctico: apagar la auditoría en tests que no la están probando, y en
 * entornos efímeros donde el rastro no tiene a quién servirle.
 *
 * Declara `supportsTransactions: true` a propósito, aunque no haga nada con
 * ellas: no puede fallar por revertirse, porque no escribió nada. Rechazar la
 * transacción obligaría a los tests a cambiar de forma según el store, que es
 * justo lo contrario de lo que un contrato debe permitir.
 */
export class NullAuditStore implements AuditStore {
  readonly name = 'null'
  readonly supportsTransactions = true

  async write(_entry: AuditEntry): Promise<void> {
    // Intencionadamente vacío.
  }
}
