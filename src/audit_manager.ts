import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import type { TransactionClientContract } from '@adonisjs/lucid/types/database'
import { ActivityBuilder } from './activity_builder.js'
import { InterleavedActorLabelError, NonTransactionalStoreError } from './errors.js'
import { redact } from './redaction.js'
import type {
  AuditActorLabelContext,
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

// ---------------------------------------------------------------------------
// `ctx.read`: la etiqueta del actor, leída por la transacción del evento.
//
// Con trx, cada `read` corre dentro de un SAVEPOINT crudo con nombre único, de
// modo que una consulta que falle dentro (en PG, 22P02 y compañía) no aborte la
// transacción del llamante. Lo delicado no es el savepoint, sino su cierre:
// `RELEASE x` y `ROLLBACK TO x` destruyen también los savepoints creados
// DESPUÉS de `x` en la misma conexión, y `ROLLBACK TO x` deshace además lo que
// se ejecutó desde `x`, sea de quien sea. Por eso:
//
//  - cada transacción RAÍZ tiene un TURNO: lo toma cada `read` (lo suelta al
//    cerrar su savepoint) y, solo mientras haya un `read` pendiente, la
//    escritura en el store de una fila con esa trx (la suelta antes de los
//    sinks). Nunca el resolutor entero: mientras corre código del usuario
//    fuera de un `read`, el turno está libre. Va por transacción y no por
//    conexión física: la conexión sobrevive a la trx y la hereda otra;
//  - un `read` dentro de otro (o un `log` dentro de `fn`) va a una cola hija:
//    esperar a la cola de la transacción sería esperarse a sí mismo;
//  - mientras el savepoint está abierto se escucha el SQL de la conexión, y lo
//    que no salga de la MISMA resolución (el mismo resolutor, en cualquiera de
//    sus `read`) es trabajo AJENO: el del llamante, el de otro evento y el de
//    un `log` lanzado dentro de `fn`, que es otro evento;
//  - con trabajo ajeno, un éxito NO libera el savepoint (muere en el COMMIT) y
//    un fallo, que obliga a volver a él, hace que `log` lance.
//
// No se usa `trx.transaction()` de knex: cada anidada espera a que termine la
// anterior (`_lastChild`), así que con una anidada del llamante abierta, la de
// la etiqueta se colgaría sin plazo.
// ---------------------------------------------------------------------------

/** Un `read` abierto: su transacción raíz, el `read` desde el que se lanzó y su cola hija. */
interface LabelFrame {
  readonly root: object
  readonly parent: LabelFrame | undefined
  childTail: Promise<void>
  /** La resolución que abrió el savepoint: su SQL es el único que no es ajeno. */
  readonly owner: object
  /** Pasó por la conexión SQL de otra resolución, de otro evento o del llamante. */
  foreign: boolean
  /** Ya cerró su savepoint: un trabajo que lo sobreviva no hereda su cola hija. */
  closed: boolean
}

/**
 * Estado por transacción RAÍZ (su cliente knex, ver `rootTransactionClient`):
 * la cola, los `read` con savepoint abierto y los pendientes. Las anidadas y
 * los savepoints de knex sobre la misma raíz lo comparten. No va por conexión
 * física: la conexión vuelve al pool al terminar la trx y otra trx la hereda;
 * un `fn` que no termina en la primera no puede dejarle la cola tomada.
 */
interface TransactionState {
  tail: Promise<void>
  readonly open: Set<LabelFrame>
  /** `read` lanzados sobre esta transacción que aún no soltaron su turno. */
  reads: number
  client: any
  listener: ((query: unknown) => void) | undefined
}

const activeFrame = new AsyncLocalStorage<LabelFrame>()
/**
 * A quién pertenece el SQL en curso: cada `log()` corre bajo una marca propia
 * (su `ActorLabelContext`, o un objeto vacío si no resuelve etiqueta), y lo
 * que lanza la hereda. Un `log` dentro de `fn` pone la suya: su SQL es ajeno
 * para el `read` que lo contiene.
 */
const activeOwner = new AsyncLocalStorage<object>()
const transactions = new WeakMap<object, TransactionState>()
let savepointCounter = 0

/** `audit_lbl_<n>_<8 hex>`: casa con `^[a-z][a-z0-9_]*$` y no pisa un savepoint homónimo del llamante. */
function savepointName(): string {
  savepointCounter = (savepointCounter + 1) % Number.MAX_SAFE_INTEGER
  return `audit_lbl_${savepointCounter}_${randomBytes(4).toString('hex')}`
}

function transactionState(root: object): TransactionState {
  let state = transactions.get(root)
  if (!state) {
    state = { tail: Promise.resolve(), open: new Set(), reads: 0, client: undefined, listener: undefined }
    transactions.set(root, state)
  }
  return state
}

/** El `read` abierto más cercano, en la cadena de `frame`, que va sobre la transacción raíz `root`. */
function enclosingFrameOn(frame: LabelFrame | undefined, root: object): LabelFrame | undefined {
  for (let current = frame; current; current = current.parent) {
    if (current.root === root && !current.closed) return current
  }
  return undefined
}

/**
 * El cliente knex de la transacción RAÍZ. Las anidadas reenvían sus eventos
 * `query` hacia arriba, así que ahí se ve todo el SQL de la conexión: el de la
 * trx del evento, el de sus hermanas y el de la exterior si la del evento es
 * una anidada.
 */
function rootTransactionClient(trx: TransactionClientContract): any {
  let transactor: any = trx.knexClient
  while (transactor.parentTransaction) transactor = transactor.parentTransaction
  return transactor.client
}

/**
 * Abre la ventana de un savepoint. Se llama en el MISMO tick en que se emite el
 * `SAVEPOINT`: el evento `query` de knex se emite de forma síncrona justo antes
 * de entregar la consulta al driver, así que el orden de los eventos es el
 * orden en el cable.
 */
function openWindow(state: TransactionState, frame: LabelFrame, root: any): void {
  if (!state.listener) {
    state.client = root
    state.listener = () => {
      const owner = activeOwner.getStore()
      for (const open of state.open) {
        if (owner !== open.owner) open.foreign = true
      }
    }
    root.on('query', state.listener)
  }
  state.open.add(frame)
}

/**
 * El turno de escritura de una fila de auditoría con trx. Solo se toma si hay
 * un `read` pendiente en esa transacción: entonces la fila espera a que
 * cierre, para no caer en la ventana de su savepoint (sería SQL ajeno para
 * él). Sin `read` pendiente no se espera a nadie, como en 1.0.0. Dentro de
 * `fn` de un `read` sobre esta transacción no se toma: sería esperarse a sí
 * mismo, y la fila ya cuenta como ajena para ese `read`. Devuelve con qué
 * soltarlo.
 */
async function takeWriteTurn(trx: TransactionClientContract | undefined): Promise<() => void> {
  // Una trx que no es de Lucid/knex (la de un store propio) no tiene `read`
  // posibles ni turno que tomar: la fila va al store como en 1.0.0.
  if (!trx || !(trx as any).knexClient) return () => {}
  const root = rootTransactionClient(trx)
  const state = transactions.get(root)
  if (!state || state.reads === 0 || enclosingFrameOn(activeFrame.getStore(), root)) return () => {}
  let release!: () => void
  const mine = new Promise<void>((resolve) => (release = resolve))
  const previous = state.tail
  state.tail = previous.then(() => mine)
  await previous
  return release
}

function closeWindow(state: TransactionState, frame: LabelFrame): void {
  state.open.delete(frame)
  if (state.open.size === 0 && state.listener) {
    state.client.removeListener('query', state.listener)
    state.client = undefined
    state.listener = undefined
  }
}

/**
 * El `ctx` de UNA resolución de etiqueta. Recoge lo que el manager necesita
 * saber después del resolutor, porque el resolutor puede tragarse cualquier
 * error de `read`:
 *  - `fatal`: la transacción ya no es fiable (no se pudo abrir el savepoint, o
 *    no se pudo volver a él), o volver a él deshizo trabajo ajeno;
 *  - `rolledBack`: alguna lectura terminó volviendo a su savepoint, así que la
 *    etiqueta queda en `null`.
 */
class ActorLabelContext {
  readonly api: AuditActorLabelContext
  fatal: { error: unknown } | undefined
  rolledBack = false

  #event: string
  #trx: TransactionClientContract | undefined
  #pending: Promise<unknown>[] = []
  #closed = false

  constructor(event: string, trx: TransactionClientContract | undefined) {
    this.#event = event
    this.#trx = trx
    this.api = Object.freeze({ read: <T>(fn: ReadFn<T>) => this.read(fn) })
  }

  read<T>(fn: ReadFn<T>): Promise<T> {
    const run: Promise<T> = this.#closed
      ? Promise.reject(
          new Error('[audit] ctx.read se llamó después de que el evento se registrara: no se ejecuta.')
        )
      : this.#trx
        ? this.#readInSavepoint(this.#trx, fn)
        : (async () => fn(undefined))()

    // El manager espera estas promesas y lee su resultado por `fatal` y
    // `rolledBack`: un resolutor que no las espere no deja un rechazo suelto.
    run.catch(() => {})
    if (!this.#closed) this.#pending.push(run)
    return run
  }

  /** Espera a TODOS los `read` lanzados (también los que lancen otros `read`) y cierra el ctx. */
  async settle(): Promise<void> {
    let seen = -1
    while (seen !== this.#pending.length) {
      seen = this.#pending.length
      await Promise.allSettled(this.#pending)
    }
    this.#closed = true
  }

  /** El evento ya está escrito (o no se pudo): un `read` tardío ya no se ejecuta. */
  finish(): void {
    this.#closed = true
  }

  #fail(error: unknown): void {
    if (!this.fatal) this.fatal = { error }
  }

  async #readInSavepoint<T>(trx: TransactionClientContract, fn: ReadFn<T>): Promise<T> {
    if (!(trx as any).knexClient) {
      // Sin cliente knex no hay savepoint que abrir: falla como cualquier
      // `read` (etiqueta en null, el `log` sigue), sin correr `fn`.
      this.rolledBack = true
      throw new Error(
        '[audit] ctx.read necesita una transacción de Lucid (con `knexClient`) para abrir su savepoint: no se ejecuta.'
      )
    }
    const txClient: any = (trx.knexClient as any).client
    // En una trx, `acquireConnection` devuelve SU conexión: por ella van los
    // savepoints. La clave de la cola es la transacción raíz: una anidada de
    // Lucid es otro objeto sobre la misma raíz, y la conexión física la hereda
    // otra trx cuando esta termina.
    const conn: object = await txClient.acquireConnection()
    const root = rootTransactionClient(trx)
    const state = transactionState(root)
    const parent = activeFrame.getStore()
    const owner = enclosingFrameOn(parent, root)

    let release!: () => void
    const mine = new Promise<void>((resolve) => (release = resolve))
    // Pendiente desde ya: una escritura que llegue mientras espera su turno
    // también se pone a la cola (ver `takeWriteTurn`).
    state.reads++
    let previous: Promise<void>
    if (owner) {
      // Reentrada: un `read` (o un `log`) lanzado desde dentro de otro `read`
      // sobre esta transacción. Esperar a su cola sería esperarse a
      // sí mismo: va a la cola hija del `read` que lo contiene.
      previous = owner.childTail
      owner.childTail = previous.then(() => mine)
    } else {
      // El turno de la transacción, solo mientras dure este `read`.
      previous = state.tail
      state.tail = previous.then(() => mine)
    }

    await previous
    try {
      return await this.#runInSavepoint(trx, txClient, conn, root, state, parent, fn)
    } finally {
      state.reads--
      release()
    }
  }

  async #runInSavepoint<T>(
    trx: TransactionClientContract,
    txClient: any,
    conn: object,
    root: any,
    state: TransactionState,
    parent: LabelFrame | undefined,
    fn: ReadFn<T>
  ): Promise<T> {
    const frame: LabelFrame = {
      root,
      parent,
      owner: this,
      childTail: Promise.resolve(),
      foreign: false,
      closed: false,
    }
    const name = savepointName()
    // Por el cliente knex de la trx y no por `trx.rawQuery`: así la decisión
    // (¿hubo SQL ajeno?) y la emisión del cierre van en el mismo tick, sin un
    // `await` en medio por el que se cuele una consulta del llamante.
    const inFrame = <R>(work: () => R): R => activeOwner.run(this, () => activeFrame.run(frame, work))
    const sql = (statement: string): Promise<unknown> => inFrame(() => txClient.query(conn, statement))

    let opening!: Promise<unknown>
    inFrame(() => {
      openWindow(state, frame, root)
      opening = txClient.query(conn, `SAVEPOINT ${name}`)
    })

    try {
      try {
        await opening
      } catch (error) {
        // Sin savepoint no hay red: la trx ya no es fiable y el `log` lo dice,
        // aunque el resolutor se trague este error.
        this.#fail(error)
        throw error
      }

      let failure: unknown
      try {
        const result = await inFrame(async () => fn(trx))
        if (frame.foreign) {
          // Con SQL ajeno en la ventana, liberar destruiría los savepoints que
          // el llamante abrió después del nuestro: se deja, y muere en el
          // COMMIT. Pero antes se sondea la subtransacción: en PG, un fallo
          // que `fn` se tragó la deja abortada, y sin RELEASE nadie lo vería;
          // el COMMIT del llamante devolvería ROLLBACK sin error.
          await sql('SELECT 1')
          return result
        }
        await sql(`RELEASE SAVEPOINT ${name}`)
        return result
      } catch (error) {
        // `fn` lanzó, o el RELEASE falló porque la subtransacción quedó
        // abortada (en PG, aunque el resolutor se tragara su error).
        failure = error
      }

      this.rolledBack = true
      try {
        await sql(`ROLLBACK TO SAVEPOINT ${name}`)
        await sql(`RELEASE SAVEPOINT ${name}`)
      } catch (error) {
        this.#fail(error)
        throw error
      }
      if (frame.foreign) {
        // Volver al savepoint deshizo también lo que el llamante ejecutó en la
        // ventana. Seguir con la etiqueta en null sería confirmar sin ello.
        this.#fail(new InterleavedActorLabelError(this.#event, failure))
      }
      throw failure
    } finally {
      frame.closed = true
      closeWindow(state, frame)
    }
  }
}

type ReadFn<T> = (client: TransactionClientContract | undefined) => T | Promise<T>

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

    // ANTES de resolver la etiqueta: con trx, el resolutor puede consultar por
    // ella, y no se consulta nada para un evento que no se va a poder escribir.
    // `write()` lo vuelve a comprobar para quien entra por `activity()`.
    if (writeOptions.trx && !this.store.supportsTransactions) {
      throw new NonTransactionalStoreError(this.store.name)
    }

    const resolved = 'actor' in options ? actor : this.#config.resolveActor?.()

    // El ctx de la etiqueta vive hasta que la fila está escrita. Es también la
    // marca del SQL de este evento.
    const labels =
      resolved && this.#config.resolveActorLabel ? new ActorLabelContext(event, writeOptions.trx) : undefined

    return activeOwner.run(labels ?? {}, () =>
      this.#logOwned(event, entity, resolved, labels, { current, previous, description, batchId, ...writeOptions })
    )
  }

  async #logOwned(
    event: string,
    entity: AuditTarget | null | undefined,
    resolved: AuditTarget | null | undefined,
    labels: ActorLabelContext | undefined,
    options: Omit<AuditLogOptions, 'actor'>
  ): Promise<void> {
    const { current, previous, description, batchId, ...writeOptions } = options
    try {
      const builder = this.activity().making(event)

      if (resolved) {
        if (isFullModel(resolved)) builder.by(resolved)
        else builder.by(resolved.type, resolved.uuid)

        const label = labels ? await this.#resolveLabel(resolved, labels) : null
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
    } finally {
      labels?.finish()
    }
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

    // Marca propia: dentro de `fn` de un `read`, esta fila es SQL ajeno para
    // él, entre por `log()`, por `activity()` o por aquí. Si `fn` falla
    // después, volver al savepoint se la lleva y el `log` exterior lo dice
    // (E_AUDIT_LABEL_INTERLEAVED) en vez de callarlo.
    return activeOwner.run({}, async () => {
      // El turno cubre solo la escritura del store y se suelta antes de los
      // sinks: un sink que registra con la misma trx no se espera a sí mismo.
      const release = await takeWriteTurn(options?.trx)
      try {
        await this.store.write(safe, options)
      } finally {
        release()
      }

      for (const sink of this.sinks) {
        try {
          await sink.emit(safe)
        } catch (error) {
          this.#reportSinkFailure(sink, safe, error)
        }
      }
    })
  }

  async #resolveLabel(actor: AuditActorRef | AuditableModel, ctx: ActorLabelContext): Promise<string | null> {
    let label: string | null
    try {
      label = (await this.#config.resolveActorLabel!(actor, ctx.api)) ?? null
    } catch {
      // Un nombre bonito no vale romper el registro del evento.
      label = null
    }

    // Antes de escribir: un `read` que el resolutor no esperó podría volver a
    // su savepoint DESPUÉS de la fila de auditoría y llevársela.
    await ctx.settle()

    // Lo que no se traga: la trx ya no es fiable, o se deshizo trabajo del
    // llamante. El resolutor pudo tragarse el rechazo de `read`; el manager no.
    if (ctx.fatal) throw ctx.fatal.error

    return ctx.rolledBack ? null : label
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
