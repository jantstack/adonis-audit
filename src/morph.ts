import { MissingMorphNameError } from './errors.js'

/**
 * Lee el nombre morph de una instancia.
 *
 * El decorador `@MorphMap('users')` deja el nombre en
 * `prototype.__morphMapName`. Este paquete solo LEE esa propiedad: no depende
 * del paquete que la escribe ni de un registro global que haya que tener
 * poblado en el momento del log. Acoplamiento cero a cambio de un contrato
 * documentado — y una lectura directa en vez de una búsqueda lineal por un mapa.
 */
export function morphNameOf(value: any): string {
  const name = value?.__morphMapName
  if (typeof name !== 'string' || !name) {
    throw new MissingMorphNameError(value?.constructor?.name ?? '(anónimo)')
  }
  return name
}

/** Igual, pero sin lanzar: para las refs ligeras `{ type, uuid }` y los best-effort. */
export function morphNameOrNull(value: any): string | null {
  if (!value || typeof value !== 'object') return null
  const name = value.__morphMapName ?? value.type
  return typeof name === 'string' && name ? name : null
}
