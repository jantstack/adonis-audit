import type { TransactionClientContract } from '@adonisjs/lucid/types/database'

/**
 * Una entrada de auditoría ya resuelta, lista para persistir.
 *
 * Las claves son snake_case porque coinciden 1:1 con las columnas de
 * `activity_logs`: la entrada es el registro, no un DTO intermedio.
 */
export interface AuditEntry {
  /** Nombre legible del actor, CONGELADO en el momento del evento. */
  name: string | null
  /** Morph del actor (causer) y su id. */
  model_type: string | null
  model_id: string | null
  /** Nombre del evento: `<dominio>.<verbo>`. */
  event: string | null
  /** Morph de la entidad afectada y su id. */
  entity_type: string | null
  entity_id: string | null
  /** Estado posterior y anterior. `null` significa "no aplica" (create/delete). */
  current: Record<string, any> | null
  previous: Record<string, any> | null
  /** Agrupador de tanda, para eventos emitidos juntos. */
  batch_id: string | null
  description: string
}

/** Contrato mínimo para que un modelo sea actor o entidad de un evento. */
export interface AuditableModel {
  /** Identificador que se persiste en `model_id` / `entity_id`. */
  getModelId(): string
  /**
   * Snapshot explícito. Si se define, sustituye al derivado de la
   * serialización — úsalo para auditar MÁS o MENOS que lo que sale por la API,
   * no como mecanismo de seguridad (para eso está `serializeAs: null`).
   */
  toLog?(): Record<string, any>
}

export interface AuditWriteOptions {
  /**
   * Transacción a la que colgar la escritura. Solo la aceptan los stores con
   * `supportsTransactions: true`; pasársela a otro lanza en vez de ignorarse.
   */
  trx?: TransactionClientContract
}

/**
 * El destino que guarda la verdad. Exactamente UNO por aplicación.
 *
 * Se distingue de un sink en dos cosas: su fallo SÍ rompe el flujo cuando la
 * escritura va dentro de una transacción, y es el único que puede implementar
 * además `AuditReader`.
 */
export interface AuditStore {
  readonly name: string

  /**
   * Declara si sabe participar de una transacción del consumidor.
   *
   * Es parte del contrato y no un detalle: un store HTTP o de fichero no puede
   * revertirse con el negocio. Ocultarlo produciría el peor fallo posible en
   * auditoría — que el llamante crea que quedó registrado cuando no.
   */
  readonly supportsTransactions: boolean

  write(entry: AuditEntry, options?: AuditWriteOptions): Promise<void>
}

/** Filtros portables de consulta. Deliberadamente pobres: lo que cualquier backend puede cumplir. */
export interface AuditQuery {
  event?: string
  entityType?: string
  entityId?: string
  actorType?: string
  actorId?: string
  batchId?: string
  page?: number
  perPage?: number
}

export interface AuditPage {
  data: AuditEntry[]
  meta: { total: number; page: number; perPage: number; lastPage: number }
}

/**
 * Capacidad OPCIONAL de consulta.
 *
 * Aquí es donde la auditoría se separa de un motor de autorización: allí todos
 * los drivers responden la misma pregunta, aquí hay dos verbos distintos
 * (*append*, que todos cumplen, y *query*, que no). Un consumidor que exponga
 * un endpoint de lectura debe verificar esta capacidad al ARRANCAR.
 */
export interface AuditReader {
  read(query: AuditQuery): Promise<AuditPage>
}

/** Destino secundario. Cero o más. Nunca recibe transacción, nunca rompe el flujo. */
export interface AuditSink {
  readonly name: string
  emit(entry: AuditEntry): void | Promise<void>
}

/**
 * Resuelve el actor de la petición en curso. Lo aporta la aplicación: los
 * guards son suyos.
 *
 * Puede devolver la ref ligera o la instancia completa — el motor distingue las
 * dos. Restringirlo a la ref obligaría a quien ya tiene el modelo cargado a
 * desmontarlo a mano para volver a montarlo dentro.
 */
export type AuditActorResolver = () => AuditTarget | null | undefined

/** Referencia ligera a un actor o entidad: morph + id, sin cargar el modelo. */
export interface AuditActorRef {
  type: string
  uuid: string
}

/**
 * Actor o entidad: la instancia completa, o la ref ligera.
 *
 * Las dos formas existen porque no siempre merece la pena cargar el modelo solo
 * para dejar constancia de él — y en un `deleted` a veces ya no se puede.
 */
export type AuditTarget = AuditActorRef | AuditableModel

export interface AuditConfig {
  store: AuditStore
  sinks?: AuditSink[]
  /**
   * Nombres de campo que se eliminan SIEMPRE del snapshot, incluso de un
   * `toLog()` explícito. Se suman a los que trae el paquete de serie.
   */
  redact?: (string | RegExp)[]
  /** Interruptor global. `false` convierte cada `log()` en un no-op. */
  enabled?: boolean
  /**
   * Quién está actuando en la petición en curso.
   *
   * Lo aporta la aplicación porque los guards son suyos: el paquete no sabe si
   * tienes `users`, `admins`, `integrations` o cualquier otra cosa.
   */
  resolveActor?: AuditActorResolver
  /**
   * Nombre legible del actor, para CONGELARLO en la columna `name`.
   *
   * Es un snapshot deliberado: el historial conserva cómo se llamaba quien
   * actuó, aunque después se renombre o se borre la cuenta.
   *
   * El segundo argumento (1.1.0) permite leer por la transacción del evento
   * con `ctx.read(fn)`; un resolutor de un solo argumento sigue valiendo.
   */
  resolveActorLabel?: (
    actor: AuditActorRef | AuditableModel,
    ctx: AuditActorLabelContext
  ) => string | null | Promise<string | null>
}

/**
 * Segundo argumento de `resolveActorLabel` (1.1.0).
 *
 * Existe para que el nombre de quien actúa pueda leerse por la transacción del
 * evento en vez de pedir OTRA conexión al pool: con tantas operaciones
 * simultáneas como conexiones, esa segunda petición se espera a sí misma hasta
 * agotar el plazo.
 */
export interface AuditActorLabelContext {
  /**
   * Ejecuta `fn` con el cliente de la transacción del evento, o con
   * `undefined` si el evento no va en una transacción (entonces no se ejecuta
   * ningún SQL extra).
   *
   * Con transacción, `fn` corre dentro de un savepoint propio: si una de sus
   * consultas falla, se vuelve al savepoint, la etiqueta queda en `null` y la
   * transacción del llamante sigue sana (también en PostgreSQL). Quien no llame
   * a `read` no paga nada.
   *
   * No lo mezcles con trabajo concurrente del llamante sobre la misma
   * transacción: si la lectura falla mientras ese trabajo corre, volver al
   * savepoint lo deshace, y `log` lanza `InterleavedActorLabelError`.
   */
  read<T>(fn: (client: TransactionClientContract | undefined) => T | Promise<T>): Promise<T>
}

/** Opciones de la API de alto nivel `manager.log()`. */
export interface AuditLogOptions extends AuditWriteOptions {
  /** Actor explícito. `null` fuerza "sin actor" (p. ej. un login fallido). */
  actor?: AuditActorRef | AuditableModel | null
  current?: Record<string, any> | null
  previous?: Record<string, any> | null
  description?: string
  batchId?: string
}

export function isAuditReader(store: AuditStore): store is AuditStore & AuditReader {
  return typeof (store as any).read === 'function'
}
