import { afterCreate, afterDelete, afterUpdate, beforeUpdate } from '@adonisjs/lucid/orm'
import type { BaseModel } from '@adonisjs/lucid/orm'
import type { NormalizeConstructor } from '@adonisjs/core/types/helpers'
import { isRedactedFieldName } from './redaction.js'
import { resolveAuditManager } from './manager_resolver.js'

export type AuditableEvent = 'created' | 'updated' | 'deleted'

/** Lo que `beforeUpdate` deja preparado para `afterUpdate`, sin ensuciar el modelo. */
const STASH = Symbol('auditStash')

/**
 * Transición declarativa: traduce un cambio de estado a un evento semántico
 * (`integration.revoked` cuando `isActive` pasa de true a false) en lugar del
 * genérico `<prefijo>.updated`. Un historial de eventos con nombre vale mucho
 * más que uno de diffs anónimos.
 */
export interface AuditTransition {
  /** Predicado sobre el modelo en `beforeUpdate` — `$dirty`/`$original` ya son válidos. */
  when: (model: any) => boolean
  event: string
  describe?: (model: any) => string
  /** Valores concretos a registrar. Si omite `current`, se usa el snapshot. */
  capture?: (model: any) => {
    current?: Record<string, any> | null
    previous?: Record<string, any> | null
  }
}

export interface AuditableOptions {
  events?: AuditableEvent[]
  /** Campos a excluir del rastro. Conveniencia, NO el mecanismo de seguridad. */
  exclude?: string[]
  /** Si se define, solo estos campos se auditan. */
  include?: string[]
  eventPrefix?: string
  transitions?: AuditTransition[]
}

/**
 * Claves auditables de un modelo, con la decisión tomada en la capa correcta.
 *
 * `@column({ serializeAs: null })` —el equivalente en Lucid al `$hidden` de
 * Eloquent— es una declaración que actúa SOLO al serializar. `$attributes`, en
 * cambio, es la copia que va hacia la base de datos; leer de ahí rodea la
 * protección por completo, y deja el campo oculto en el JSON de la API pero
 * visible en el rastro de auditoría, que es donde más dura y donde más gente
 * puede leerlo.
 *
 * De ahí la regla del paquete: **auditable ⊆ serializable**. Una declaración,
 * hecha donde el programador ya piensa en qué es sensible, y dos efectos.
 *
 * El NOMBRE de la clave sale de la capa de atributos, no de `serializeAs`: la
 * ruta de diff trabaja con `$dirty`/`$original`, que hablan en atributos.
 * Mezclar los dos vocabularios daría snapshots cuyas claves no casan entre un
 * `created` y un `updated` del mismo modelo.
 */
function serializableKeys(model: any): string[] {
  const Model = model.constructor as any
  return Object.keys(model.$attributes ?? {}).filter((key) => {
    const column = Model.$getColumn?.(key)
    // Sin definición de columna no hay forma de saber si es sensible. Ante la
    // duda, fuera: en auditoría el fallo caro es de más, no de menos.
    if (!column) return false
    return column.serializeAs !== null
  })
}

/**
 * Mixin que registra automáticamente los eventos CRUD de un modelo Lucid.
 *
 *   class Foo extends compose(BaseModel, hasUuid, auditable({ eventPrefix: 'foo' })) {}
 *
 * Semántica:
 *  - `created`: `previous = null`, `current = snapshot`
 *  - `updated`: si casa una transición emite SU evento; si no, el diff de los
 *    campos auditables que cambiaron
 *  - `deleted`: `previous = snapshot`, `current = null`
 *
 * Dentro de una transacción del modelo (`$trx`) el registro participa de ella y
 * revierte con el negocio.
 */
export const auditable = (options: AuditableOptions = {}) => {
  const events = options.events ?? ['created', 'updated', 'deleted']
  const exclude = new Set(options.exclude ?? [])
  const include = options.include ? new Set(options.include) : null
  const transitions = options.transitions ?? []

  const passesOptions = (key: string): boolean => (include ? include.has(key) : !exclude.has(key))

  return <Model extends NormalizeConstructor<typeof BaseModel>>(superclass: Model) => {
    class WithAudit extends superclass {
      static get $auditPrefix(): string {
        return options.eventPrefix ?? (this as any).table ?? 'model'
      }

      /**
       * El filtro, compartido por las DOS rutas.
       *
       * Que sea una sola función ES el arreglo. La versión anterior aplicaba
       * `toLog()` al crear y borrar, pero la ruta de `updated` leía
       * `$dirty`/`$attributes` sin pasar por ningún filtro equivalente: un campo
       * protegido en el snapshot quedaba expuesto en el diff. Y el diff es el
       * caso peor — un cambio de contraseña dejaba registrado el hash viejo Y el
       * nuevo, para siempre, en una tabla con más lectores que la original.
       */
      static $auditAllows(key: string, redactRules: (string | RegExp)[]): boolean {
        return passesOptions(key) && !isRedactedFieldName(key, redactRules)
      }

      /**
       * Snapshot para `created` / `deleted`.
       *
       * `toLog()` da FORMA: auditar más o menos que lo serializado, campos
       * calculados, denormalizaciones. La SEGURIDAD la dan `serializeAs: null`
       * y la redacción por nombre, que se aplican pase lo que pase — incluso
       * sobre un `toLog()` explícito, que es justo donde el programador cree que
       * ya lo tiene resuelto y donde una columna añadida seis meses después se
       * cuela sin que nadie lo note.
       */
      static $auditSnapshot(model: any, redactRules: (string | RegExp)[]): Record<string, any> {
        const source: Record<string, any> =
          typeof model.toLog === 'function'
            ? model.toLog()
            : Object.fromEntries(serializableKeys(model).map((key) => [key, model[key]]))

        const out: Record<string, any> = {}
        for (const key of Object.keys(source)) {
          if (this.$auditAllows(key, redactRules)) out[key] = source[key]
        }
        return out
      }

      @afterCreate()
      static async $auditCreated(model: any) {
        if (!events.includes('created')) return
        const manager = await resolveAuditManager()
        if (!manager) return

        await manager.log(`${this.$auditPrefix}.created`, model, {
          current: this.$auditSnapshot(model, manager.redactionRules),
          previous: null,
          trx: model.$trx ?? undefined,
        })
      }

      /**
       * Se ejecuta ANTES del save porque después ya no hay forma de saber qué
       * estaba sucio: Lucid sincroniza `$original` con `$attributes` al persistir.
       */
      @beforeUpdate()
      static $auditCaptureUpdate(model: any) {
        if (!events.includes('updated')) return

        // 1) Transiciones declaradas: gana la primera que case.
        for (const transition of transitions) {
          try {
            if (transition.when(model)) {
              model[STASH] = {
                kind: 'transition' as const,
                event: transition.event,
                description: transition.describe ? transition.describe(model) : undefined,
                captured: transition.capture ? transition.capture(model) : null,
              }
              return
            }
          } catch {
            // Un predicado roto no puede impedir el save del negocio.
          }
        }

        // 2) Diff genérico. La restricción `⊆ serializable` se aplica AQUÍ,
        //    igual que en el snapshot: es la misma frontera para las dos rutas.
        const serializable = new Set(serializableKeys(model))
        const original: Record<string, any> = model.$original ?? {}
        const previous: Record<string, any> = {}

        for (const key of Object.keys(model.$dirty ?? {})) {
          if (!serializable.has(key)) continue
          if (!passesOptions(key)) continue
          // `?? null` y no el valor crudo: un campo que nunca se asignó da
          // `undefined`, que JSON.stringify ELIMINA de la fila. El rastro
          // quedaría ambiguo — no se podría distinguir "no se auditó" de
          // "estaba vacío". `false`, `0` y `''` pasan intactos.
          previous[key] = original[key] ?? null
        }

        model[STASH] = { kind: 'generic' as const, previous }
      }

      @afterUpdate()
      static async $auditUpdated(model: any) {
        if (!events.includes('updated')) return

        const stash = model[STASH]
        delete model[STASH]
        if (!stash) return

        const manager = await resolveAuditManager()
        if (!manager) return
        const rules = manager.redactionRules

        if (stash.kind === 'transition') {
          const payload: { current?: any; previous?: any; description?: string } = {}
          if (stash.captured && 'current' in stash.captured) payload.current = stash.captured.current
          if (stash.captured && 'previous' in stash.captured)
            payload.previous = stash.captured.previous
          if (stash.description !== undefined) payload.description = stash.description

          await manager.log(stash.event, model, { ...payload, trx: model.$trx ?? undefined })
          return
        }

        // La redacción se aplica al final, cuando ya se conocen las reglas
        // configuradas: `beforeUpdate` es síncrono y no puede resolver el motor.
        const previous: Record<string, any> = {}
        const current: Record<string, any> = {}
        for (const [key, value] of Object.entries(stash.previous as Record<string, any>)) {
          if (!this.$auditAllows(key, rules)) continue
          previous[key] = value
          current[key] = model.$attributes?.[key] ?? null
        }

        // Solo cambiaron campos no auditables → no se genera ruido.
        if (Object.keys(previous).length === 0) return

        await manager.log(`${this.$auditPrefix}.updated`, model, {
          current,
          previous,
          trx: model.$trx ?? undefined,
        })
      }

      @afterDelete()
      static async $auditDeleted(model: any) {
        if (!events.includes('deleted')) return
        const manager = await resolveAuditManager()
        if (!manager) return

        await manager.log(`${this.$auditPrefix}.deleted`, model, {
          current: null,
          previous: this.$auditSnapshot(model, manager.redactionRules),
          trx: model.$trx ?? undefined,
        })
      }
    }

    return WithAudit
  }
}
