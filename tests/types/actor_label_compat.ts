/**
 * Fixture de TIPOS (criterio 1): no se ejecuta, lo compila `npm run typecheck`.
 *
 * Fija dos promesas de la 1.1.0:
 *  - un `resolveActorLabel` escrito para la 1.0.0, de UN argumento, sigue
 *    compilando sin tocarlo;
 *  - el contexto nuevo se exporta desde la raíz del paquete y desde `/types`,
 *    y el ejemplo del README compila tal cual.
 */

import { defineAuditConfig, InterleavedActorLabelError } from '../../index.js'
import type { AuditActorLabelContext, AuditConfig } from '../../index.js'
import type { AuditActorLabelContext as FromTypes } from '../../src/types.js'
import { TestAccount } from '../helpers/models.js'

// Un resolutor de la 1.0.0: un solo argumento, síncrono.
const legacySync: AuditConfig['resolveActorLabel'] = (actor) =>
  'uuid' in actor ? actor.uuid : actor.getModelId()

// Un resolutor de la 1.0.0: un solo argumento, asíncrono, pasado a defineAuditConfig.
defineAuditConfig({
  resolveActorLabel: async (actor) => ('uuid' in actor ? actor.uuid : null),
})
defineAuditConfig({ resolveActorLabel: legacySync })

// El ejemplo del README de la 1.1.0, tal cual.
defineAuditConfig({
  resolveActorLabel: (actor, ctx) =>
    ctx
      .read((client) =>
        TestAccount.find('uuid' in actor ? actor.uuid : actor.getModelId(), client ? { client } : undefined)
      )
      .then((account) => account?.displayName ?? null),
})

// El contexto es el mismo tipo por las dos entradas públicas.
const sameType = (ctx: AuditActorLabelContext): FromTypes => ctx
void sameType

// `read` conserva el tipo de lo que devuelve `fn`.
async function inferred(ctx: AuditActorLabelContext): Promise<number> {
  return ctx.read(() => 1)
}
void inferred

async function wrong(ctx: AuditActorLabelContext): Promise<number> {
  // @ts-expect-error: `read` devuelve lo que devuelve `fn`, no otra cosa.
  return ctx.read(() => 'texto')
}
void wrong

// El error nuevo se exporta y lleva su código.
const code: string = InterleavedActorLabelError.code
void code
