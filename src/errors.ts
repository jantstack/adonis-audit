import { Exception } from '@adonisjs/core/exceptions'

/**
 * Se pidió escribir dentro de una transacción a un store que no sabe
 * participar de ella.
 *
 * Lanza en vez de descartar la transacción en silencio: el llamante pidió
 * atomicidad explícitamente, y devolverle un "ok" sin dársela es la forma más
 * dañina de fallar en un sistema de auditoría — el rastro parece existir.
 */
export class NonTransactionalStoreError extends Exception {
  static status = 500
  static code = 'E_AUDIT_STORE_NOT_TRANSACTIONAL'

  constructor(storeName: string) {
    super(
      `El store de auditoría '${storeName}' no participa de transacciones, pero se le pasó una. ` +
        `Usa el store 'database' para eventos transaccionales, o emite este evento fuera de la transacción.`
    )
  }
}

/** El store configurado no sabe leer y alguien pidió consultar el historial. */
export class AuditStoreNotReadableError extends Exception {
  static status = 500
  static code = 'E_AUDIT_STORE_NOT_READABLE'

  constructor(storeName: string) {
    super(
      `El store de auditoría '${storeName}' no implementa AuditReader: no puede consultarse el historial. ` +
        `Verifica esta capacidad al arrancar con isAuditReader(store) si tu aplicación expone lectura.`
    )
  }
}

/**
 * Alguien intentó modificar o borrar una entrada ya escrita.
 *
 * El rastro es de solo-inserción: una auditoría que se puede reescribir no
 * prueba nada. Se lanza en vez de ignorarse para que el intento sea visible.
 */
export class ImmutableAuditRecordError extends Exception {
  static status = 500
  static code = 'E_AUDIT_RECORD_IMMUTABLE'

  constructor(action: string, uuid: string) {
    super(
      `No se puede ${action} la entrada de auditoría ${uuid}: el rastro es de solo-inserción. ` +
        `Si necesitas anular un evento, registra uno nuevo que lo compense.`
    )
  }
}

/** El modelo participa en auditoría polimórfica pero no declara su morph. */
export class MissingMorphNameError extends Exception {
  static status = 500
  static code = 'E_AUDIT_MISSING_MORPH_NAME'

  constructor(modelName: string) {
    super(
      `El modelo ${modelName} no declara un morph name (@MorphMap). ` +
        `Sin él no se puede registrar de forma polimórfica en el log de auditoría.`
    )
  }
}

/**
 * La etiqueta del actor falló dentro de `ctx.read` mientras el llamante tenía
 * trabajo CONCURRENTE en la misma transacción, y volver al savepoint de la
 * etiqueta lo ha deshecho también.
 *
 * `ROLLBACK TO` deshace todo lo que se ejecutó en la conexión después del
 * savepoint, sea de quien sea. Lanza en vez de seguir con la etiqueta en
 * `null` porque seguir sería dejar que la transacción confirme sin parte del
 * trabajo del llamante y sin que nadie lo sepa. El error original de la
 * lectura viaja en `cause`.
 */
export class InterleavedActorLabelError extends Exception {
  static status = 500
  static code = 'E_AUDIT_LABEL_INTERLEAVED'

  constructor(event: string, cause: unknown) {
    super(
      `La etiqueta del actor del evento '${event}' falló dentro de ctx.read mientras la misma transacción ` +
        `ejecutaba otras consultas, y volver a su savepoint las ha deshecho también. ` +
        `No mezcles ctx.read con trabajo concurrente sobre la misma transacción; revierte esta transacción.`,
      { cause }
    )
  }
}
