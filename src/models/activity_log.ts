import { BaseModel, beforeDelete, beforeUpdate, column, scope } from '@adonisjs/lucid/orm'
import { DateTime } from 'luxon'
import { hasUuid } from '../traits/has_uuid.js'
import { ImmutableAuditRecordError } from '../errors.js'

/**
 * El registro de auditoría.
 *
 * Nace con PK `uuid`, no con un entero autoincremental. Esa decisión, que
 * parece de estilo, es la que hace que este paquete no necesite el hack que
 * obligaba el paquete al que sustituye: allí el modelo interno usaba PK `id` y
 * el consumidor tenía que sobreescribir un singleton global desde un provider
 * para poder usar el suyo. Aquí el estado ilegal no existe.
 *
 * Las columnas se declaran en snake_case tal cual: este modelo ES el registro,
 * no una vista sobre él, y sus claves coinciden con `AuditEntry`.
 */
export default class ActivityLog extends hasUuid(BaseModel) {
  static table = 'activity_logs'
  static primaryKey = 'uuid'
  static selfAssignPrimaryKey = true

  @column({ isPrimary: true })
  declare uuid: string

  /** Nombre legible del actor, congelado: sobrevive a renombrados y borrados. */
  @column()
  declare name: string | null

  @column()
  declare description: string

  /** Actor (causer): morph + id. */
  @column()
  declare model_type: string | null

  @column()
  declare model_id: string | null

  @column()
  declare event: string | null

  /** Entidad afectada: morph + id. */
  @column()
  declare entity_type: string | null

  @column()
  declare entity_id: string | null

  /**
   * Los dos estados van serializados a mano porque los motores no coinciden:
   * Postgres devuelve el `json` ya parseado, SQLite y MySQL devuelven la
   * cadena. Sin esto el paquete "funciona" en Postgres y devuelve strings en
   * los otros dos, que es peor que no soportarlos — el consumidor no se entera
   * hasta que alguien lee un log en producción.
   */
  @column({
    prepare: (value: Record<string, any> | null) =>
      value === null || value === undefined ? value : JSON.stringify(value),
    consume: (value: unknown) => (typeof value === 'string' ? JSON.parse(value) : value),
  })
  declare current: Record<string, any> | null

  @column({
    prepare: (value: Record<string, any> | null) =>
      value === null || value === undefined ? value : JSON.stringify(value),
    consume: (value: unknown) => (typeof value === 'string' ? JSON.parse(value) : value),
  })
  declare previous: Record<string, any> | null

  @column()
  declare batch_id: string | null

  @column.dateTime({ autoCreate: true })
  declare createdAt: DateTime

  @column.dateTime({ autoCreate: true, autoUpdate: true })
  declare updatedAt: DateTime

  /**
   * El rastro es de solo-inserción, y estos dos hooks lo defienden desde dentro
   * de la aplicación.
   *
   * Sin ellos, `ActivityLog` es un modelo Lucid normal y cualquier código
   * —propio o de un paquete de terceros— puede reescribir la historia con un
   * `merge().save()` sin dejar señal de que lo hizo. Para un paquete que vende
   * auditoría, permitirlo es contradecir el producto.
   *
   * Esto es resistencia, no garantía: `ActivityLog.query().delete()` va por el
   * query builder y no dispara hooks (a propósito — es como los tests limpian).
   * El endurecimiento de verdad se hace en la base de datos, revocando UPDATE y
   * DELETE al rol de la aplicación; el README lo documenta.
   */
  @beforeUpdate()
  static preventUpdate(row: ActivityLog) {
    throw new ImmutableAuditRecordError('actualizar', row.uuid)
  }

  @beforeDelete()
  static preventDelete(row: ActivityLog) {
    throw new ImmutableAuditRecordError('borrar', row.uuid)
  }

  /** Diff con shape `{ campo: { oldValue, newValue } }`. */
  changes(): Record<string, { oldValue: any; newValue: any }> {
    const before: Record<string, any> = this.previous ?? {}
    const after: Record<string, any> = this.current ?? {}
    const result: Record<string, { oldValue: any; newValue: any }> = {}
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (before[key] !== after[key]) result[key] = { oldValue: before[key], newValue: after[key] }
    }
    return result
  }

  /** Solo los valores resultantes de los campos que cambiaron. */
  diff(): Record<string, any> {
    const before: Record<string, any> = this.previous ?? {}
    const after: Record<string, any> = this.current ?? {}
    const result: Record<string, any> = {}
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (before[key] !== after[key]) result[key] = after[key]
    }
    return result
  }

  static forEntity = scope((query, entityType: string, entityId: string) => {
    query.where('entity_type', entityType).where('entity_id', entityId)
  })

  static forCauser = scope((query, causerType: string, causerId: string) => {
    query.where('model_type', causerType).where('model_id', causerId)
  })

  static forEvent = scope((query, event: string) => {
    query.where('event', event)
  })
}
