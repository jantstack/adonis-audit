import { DatabaseAuditStore } from './stores/database_store.js'
import type { AuditConfig } from './types.js'

/**
 * Punto de entrada de `config/audit.ts`.
 *
 * Existe para que el consumidor obtenga tipado e inferencia sin importar tipos
 * a mano, y para fijar el default seguro: sin `store`, la auditoría va a la
 * base de datos — el único destino transaccional y consultable. Un default que
 * descartara el rastro sería una trampa.
 */
export function defineAuditConfig(config: Partial<AuditConfig> = {}): AuditConfig {
  return {
    store: config.store ?? new DatabaseAuditStore(),
    sinks: config.sinks ?? [],
    redact: config.redact ?? [],
    enabled: config.enabled ?? true,
    resolveActor: config.resolveActor,
    resolveActorLabel: config.resolveActorLabel,
  }
}
