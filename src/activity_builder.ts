import { morphNameOf } from './morph.js'
import type { AuditManager } from './audit_manager.js'
import type { AuditEntry, AuditableModel, AuditWriteOptions } from './types.js'

/**
 * API fluida para registrar un evento a mano.
 *
 *   await audit.activity()
 *     .making('org.archived')
 *     .by(currentUser).named('Ada Lovelace')
 *     .on(organization)
 *     .previousState({ archived: false })
 *     .queryOptions({ trx })
 *     .log('Organización archivada')
 *
 * Sin estado global: cada builder nace de un manager concreto, así que dos
 * configuraciones distintas pueden convivir en el mismo proceso — que es
 * exactamente lo que un test necesita y lo que un singleton impide.
 */
export class ActivityBuilder {
  #manager: AuditManager
  #options: AuditWriteOptions = {}

  #name: string | null = null
  #description: string | null = null
  #modelId: string | null = null
  #modelType: string | null = null
  #event: string | null = null
  #entityId: string | null = null
  #entityType: string | null = null
  #current: Record<string, any> | null = null
  #previous: Record<string, any> | null = null
  #batchId: string | null = null

  constructor(manager: AuditManager) {
    this.#manager = manager
  }

  /** Cuelga la escritura de una transacción del consumidor. */
  queryOptions(options: AuditWriteOptions): this {
    this.#options = options
    return this
  }

  /** Etiqueta legible del actor, congelada en el momento del evento. */
  named(name: string): this {
    this.#name = name
    return this
  }

  /** Actor: una instancia con `@MorphMap`, o el par (morph, id) suelto. */
  by(model: AuditableModel | string, modelId?: string): this {
    if (typeof model !== 'string') {
      this.#modelId = model.getModelId()
      this.#modelType = morphNameOf(model)
    } else if (typeof modelId === 'string') {
      this.#modelId = modelId
      this.#modelType = model
    } else {
      throw new TypeError('by(): con un morph en string hace falta también el id')
    }
    return this
  }

  making(event: string): this {
    this.#event = event
    return this
  }

  /**
   * Entidad afectada.
   *
   * Con una instancia que exponga `toLog()`, el estado actual se rellena solo.
   * Un `havingCurrent()` posterior lo sustituye — el orden importa.
   */
  on(entity: AuditableModel | string, entityId?: string): this {
    if (typeof entity !== 'string') {
      this.#entityId = entity.getModelId()
      this.#entityType = morphNameOf(entity)
      if (typeof entity.toLog === 'function') this.havingCurrent(entity.toLog())
    } else if (typeof entityId === 'string') {
      this.#entityId = entityId
      this.#entityType = entity
    } else {
      throw new TypeError('on(): con un morph en string hace falta también el id')
    }
    return this
  }

  havingCurrent(state: Record<string, any> | null): this {
    this.#current = state
    return this
  }

  previousState(state: Record<string, any> | null): this {
    this.#previous = state
    return this
  }

  /** Agrupa varias entradas emitidas juntas bajo un mismo identificador. */
  groupedBy(batchId: string): this {
    this.#batchId = batchId
    return this
  }

  /** La entrada tal y como se persistirá. Expuesta para poder afirmarla en tests. */
  entry(): AuditEntry {
    return {
      name: this.#name,
      model_id: this.#modelId,
      model_type: this.#modelType,
      event: this.#event,
      entity_id: this.#entityId,
      entity_type: this.#entityType,
      current: this.#current,
      previous: this.#previous,
      batch_id: this.#batchId,
      description: this.#description ?? this.#event ?? '',
    }
  }

  /** Cierra el builder y escribe. */
  async log(message?: string): Promise<void> {
    if (message !== undefined) this.#description = message
    await this.#manager.write(this.entry(), this.#options)
  }
}
