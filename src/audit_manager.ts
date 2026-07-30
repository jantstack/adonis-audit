import { ActivityBuilder } from './activity_builder.js'
import { NonTransactionalStoreError } from './errors.js'
import { redact } from './redaction.js'
import type {
  AuditActorRef,
  AuditConfig,
  AuditEntry,
  AuditLogOptions,
  AuditSink,
  AuditStore,
  AuditTarget,
  AuditWriteOptions,
  AuditableModel,
} from './types.js'

/** Distingue una instancia de modelo de una ref ligera `{ type, uuid }`. */
function isFullModel(value: AuditTarget): value is AuditableModel {
  return typeof (value as any)?.getModelId === 'function'
}

/**
 * El motor. Escribe en el store y abanica a los sinks.
 *
 * Los dos destinos tienen criticidad distinta y eso es todo el diseño:
 *
 *  - El **store** guarda la verdad. Si falla, el error PROPAGA. Dentro de una
 *    transacción eso revierte el negocio, que es exactamente lo que se quiere:
 *    una operación cuyo rastro no pudo escribirse no debería darse por buena.
 *  - Los **sinks** son copias. Si fallan, se registra y la vida sigue. Un
 *    colector de logs caído no puede tumbar un login.
 *
 * Mezclar ambos niveles es cómo se pierden rastros sin que nadie se entere.
 */
export class AuditManager {
  readonly store: AuditStore
  readonly sinks: AuditSink[]
  readonly enabled: boolean

  #config: AuditConfig

  constructor(config: AuditConfig) {
    this.#config = config
    this.store = config.store
    this.sinks = config.sinks ?? []
    this.enabled = config.enabled ?? true
  }

  /** Reglas de redacción extra configuradas. El mixin las necesita para el snapshot. */
  get redactionRules(): (string | RegExp)[] {
    return this.#config.redact ?? []
  }

  /** Abre un builder fluido contra este motor. */
  activity(): ActivityBuilder {
    return new ActivityBuilder(this)
  }

  /**
   * API de alto nivel: registra un evento resolviendo el actor por su cuenta.
   *
   * Es la que usan el mixin `auditable()` y el código de servicio. Pasar
   * `actor: null` explícitamente fuerza "sin actor" y desactiva la resolución
   * automática — la distinción importa para eventos como un login fallido,
   * donde no hay nadie autenticado y eso ES el dato.
   */
  async log(event: string, entity?: AuditTarget | null, options: AuditLogOptions = {}): Promise<void> {
    if (!this.enabled) return

    const { actor, current, previous, description, batchId, ...writeOptions } = options
    const resolved = 'actor' in options ? actor : this.#config.resolveActor?.()

    const builder = this.activity().making(event)

    if (resolved) {
      if (isFullModel(resolved)) builder.by(resolved)
      else builder.by(resolved.type, resolved.uuid)

      const label = await this.#resolveLabel(resolved)
      if (label) builder.named(label)
    }

    if (entity) {
      if (isFullModel(entity)) builder.on(entity)
      else builder.on(entity.type, entity.uuid)
    }

    // `!== undefined` y no un simple truthy: `null` es un valor con significado
    // —"no aplica"— y debe poder sobreescribir el snapshot que `on()` rellenó.
    if (current !== undefined) builder.havingCurrent(current)
    if (previous !== undefined) builder.previousState(previous)
    if (batchId) builder.groupedBy(batchId)
    if (writeOptions.trx) builder.queryOptions({ trx: writeOptions.trx })

    await builder.log(description ?? event)
  }

  /** Escribe una entrada ya construida. Es por donde pasa TODO lo que se persiste. */
  async write(entry: AuditEntry, options?: AuditWriteOptions): Promise<void> {
    if (!this.enabled) return

    if (options?.trx && !this.store.supportsTransactions) {
      throw new NonTransactionalStoreError(this.store.name)
    }

    // Última pasada antes de persistir. El mixin ya redacta lo que construye,
    // pero por aquí también entran entradas hechas a mano con `activity()`, y
    // esas no las ha filtrado nadie.
    const safe: AuditEntry = {
      ...entry,
      current: redact(entry.current, this.redactionRules),
      previous: redact(entry.previous, this.redactionRules),
    }

    await this.store.write(safe, options)

    for (const sink of this.sinks) {
      try {
        await sink.emit(safe)
      } catch (error) {
        this.#reportSinkFailure(sink, safe, error)
      }
    }
  }

  async #resolveLabel(actor: AuditActorRef | AuditableModel): Promise<string | null> {
    if (!this.#config.resolveActorLabel) return null
    try {
      return (await this.#config.resolveActorLabel(actor)) ?? null
    } catch {
      // Un nombre bonito no vale romper el registro del evento.
      return null
    }
  }

  #reportSinkFailure(sink: AuditSink, entry: AuditEntry, error: unknown): void {
    const details = {
      sink: sink.name,
      event: entry.event,
      err: error instanceof Error ? error.message : String(error),
    }

    // El logger de Adonis solo existe si hay una app booteada; en un test del
    // paquete no la hay. Se degrada a consola en vez de convertir un fallo
    // best-effort en una excepción.
    import('@adonisjs/core/services/logger')
      .then(({ default: logger }) => logger.warn(details, '[audit] sink falló (best-effort)'))
      .catch(() => console.warn('[audit] sink falló (best-effort)', details))
  }
}
