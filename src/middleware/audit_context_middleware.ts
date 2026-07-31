import type { HttpContext } from '@adonisjs/core/http'
import type { NextFn } from '@adonisjs/core/types/http'
import { AuditContext } from '../audit_context.js'

/**
 * Puebla el AsyncLocalStorage de auditoría con el contexto de la petición.
 *
 * Sin este middleware, `AuditContext.current()` devuelve siempre `undefined` y
 * los eventos quedan sin actor **en silencio** — que en auditoría es perder la
 * mitad del valor sin ningún síntoma. Por eso el paquete lo publica en vez de
 * limitarse a exportar el store y confiar en que cada consumidor lo cablee.
 *
 * Guarda la REFERENCIA al contexto, no el actor ya resuelto, para que la
 * resolución sea perezosa: cuando un hook de Lucid se dispara, `ctx.auth.user`
 * ya está poblado, cosa que no se puede garantizar aquí.
 *
 * Va lo más arriba posible del stack, después de la inicialización de auth.
 *
 * Nótese que NO depende de `useAsyncLocalStorage` de AdonisJS, que viene
 * apagado por defecto: el store es del paquete. `HttpContext.get()` sí lo
 * necesita, y usarlo sin habilitarlo devuelve `null` sin avisar.
 */
export default class AuditContextMiddleware {
  async handle(ctx: HttpContext, next: NextFn) {
    return AuditContext.run({ ctx }, () => next())
  }
}
