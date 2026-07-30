import ActivityLog from '../models/activity_log.js'
import type {
  AuditEntry,
  AuditPage,
  AuditQuery,
  AuditReader,
  AuditStore,
  AuditWriteOptions,
} from '../types.js'

/**
 * Store por defecto: una tabla Lucid.
 *
 * Es el único que implementa además `AuditReader`, y el único transaccional.
 * Ambas cosas van juntas y no por casualidad: es el que vive en la misma base
 * que el negocio, así que puede revertir con él y puede consultarse junto a él.
 */
export class DatabaseAuditStore implements AuditStore, AuditReader {
  readonly name = 'database'
  readonly supportsTransactions = true

  /**
   * El modelo Lucid, expuesto a propósito.
   *
   * `read()` es el contrato portable, deliberadamente pobre: lo que cualquier
   * backend puede cumplir. Cuando el consumidor sabe que su store es este,
   * consultar con Lucid le da scopes, relaciones y el paginador nativo sin
   * pedirle al contrato que finja ser un ORM. Es una salida de emergencia
   * declarada, no una filtración.
   */
  readonly model = ActivityLog

  async write(entry: AuditEntry, options?: AuditWriteOptions): Promise<void> {
    await ActivityLog.create(entry, options?.trx ? { client: options.trx } : undefined)
  }

  async read(query: AuditQuery): Promise<AuditPage> {
    const page = Math.max(1, query.page ?? 1)
    const perPage = Math.min(1000, Math.max(1, query.perPage ?? 20))

    const builder = ActivityLog.query().orderBy('created_at', 'desc')

    if (query.event) builder.where('event', query.event)
    if (query.entityType) builder.where('entity_type', query.entityType)
    if (query.entityId) builder.where('entity_id', query.entityId)
    if (query.actorType) builder.where('model_type', query.actorType)
    if (query.actorId) builder.where('model_id', query.actorId)
    if (query.batchId) builder.where('batch_id', query.batchId)

    const paginator = await builder.paginate(page, perPage)

    return {
      data: paginator.all().map((row) => ({
        name: row.name,
        model_type: row.model_type,
        model_id: row.model_id,
        event: row.event,
        entity_type: row.entity_type,
        entity_id: row.entity_id,
        current: row.current,
        previous: row.previous,
        batch_id: row.batch_id,
        description: row.description,
      })),
      meta: {
        total: paginator.total,
        page: paginator.currentPage,
        perPage: paginator.perPage,
        lastPage: paginator.lastPage,
      },
    }
  }
}
