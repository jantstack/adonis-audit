/**
 * Segunda red de seguridad del snapshot.
 *
 * La primera —y la que debería bastar— es `auditable ⊆ serializable`: un campo
 * con `@column({ serializeAs: null })` no llega al log, igual que no llega al
 * JSON de la API. Una sola declaración, en el sitio donde el programador ya
 * está pensando en qué es sensible.
 *
 * Esta lista existe para el fallo realista: no es que a alguien se le olvide
 * `toLog()`, es que dentro de seis meses añada una columna `refresh_token` y no
 * se acuerde de marcarla. Por eso se aplica SIEMPRE y al final de todo —
 * incluso encima de un `toLog()` explícito, que es justo el caso donde el
 * programador cree que ya lo tiene resuelto.
 *
 * Se puede ampliar por configuración (`redact: [...]`), nunca desactivar.
 */

/**
 * Nombres exactos, tras normalizar a snake_case en minúsculas.
 * Deliberadamente cortos: sobre-redactar también es un fallo, porque pierdes
 * el rastro sin que nadie se entere.
 */
const REDACTED_EXACT = new Set([
  'password',
  'secret',
  'token',
  'salt',
  'otp',
  'pin',
  'cvv',
  'ssn',
  'api_key',
  'apikey',
  'private_key',
  'access_key',
  'secret_key',
  'client_secret',
  'refresh_token',
  'access_token',
  'remember_token',
  'session_id',
  'card_number',
])

/** Sufijos que delatan un secreto con casi cualquier prefijo. */
const REDACTED_SUFFIXES = [
  '_password',
  '_secret',
  '_token',
  '_hash',
  '_api_key',
  '_apikey',
  '_private_key',
  '_credentials',
]

/** Prefijos, para los `password_confirmation` y compañía. */
const REDACTED_PREFIXES = ['password_', 'secret_', 'token_']

/**
 * camelCase → snake_case, en minúsculas. `refreshToken` y `refresh_token`
 * colisionan a propósito.
 *
 * El primer reemplazo separa siglas (`APIToken` → `API_Token`) y no es un
 * detalle estético: sin él quedaría `apitoken`, que no está en la lista exacta
 * ni acaba en `_token`, y el campo se auditaría en claro.
 */
export function normalizeFieldName(name: string): string {
  return name
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[-\s]+/g, '_')
    .toLowerCase()
}

export function isRedactedFieldName(name: string, extra: (string | RegExp)[] = []): boolean {
  const normalized = normalizeFieldName(name)

  if (REDACTED_EXACT.has(normalized)) return true
  if (REDACTED_SUFFIXES.some((suffix) => normalized.endsWith(suffix))) return true
  if (REDACTED_PREFIXES.some((prefix) => normalized.startsWith(prefix))) return true

  return extra.some((rule) =>
    typeof rule === 'string' ? normalizeFieldName(rule) === normalized : rule.test(name)
  )
}

/**
 * Profundidad máxima de recorrido. Un log de auditoría con estructuras más
 * hondas que esto tiene un problema peor que la redacción; el límite existe
 * para que un objeto patológico no cueste una petición.
 */
const MAX_DEPTH = 12

/**
 * Techo de nodos por entrada. La profundidad sola no acota el coste: un grafo
 * denso de referencias compartidas se re-recorre por cada camino, y 3 hijos
 * compartidos por 12 niveles son medio millón de visitas.
 */
const MAX_NODES = 10_000

/**
 * Lo que se deja en lugar de un valor que NO se pudo inspeccionar.
 *
 * Los tres bordes —demasiado hondo, ciclo, presupuesto agotado— fallan
 * CERRADOS. Devolver el valor sin inspeccionar sería fallar abierto justo donde
 * la redacción se rinde, que es precisamente donde alguien escondería algo. Y
 * en el caso del ciclo hay además un motivo mecánico: el `prepare` del modelo
 * hace `JSON.stringify`, que sobre una estructura cíclica lanza — dentro de una
 * transacción, eso tumbaría la operación de negocio por un problema de formato.
 *
 * Se marca en vez de borrarse porque aquí el hueco no revela nada sobre un
 * secreto: dice que había un contenedor y que no se pudo mirar dentro. Un log
 * que recorta en silencio miente sobre su propia completitud.
 */
const UNINSPECTED = '[audit: no inspeccionado]'

/** Solo se desciende a objetos planos y arrays: un DateTime o un Buffer se dejan intactos. */
function isPlainContainer(value: unknown): boolean {
  if (Array.isArray(value)) return true
  if (value === null || typeof value !== 'object') return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Elimina —no enmascara— los campos sensibles, **a cualquier profundidad**.
 *
 * Recorre porque el agujero real no está en la primera capa: una columna `json`
 * llamada `settings` es legítimamente serializable (el campo en sí no es
 * secreto, así que nadie le pone `serializeAs: null`) y su nombre no casa con
 * ninguna regla. Sin recorrer, un `settings.api_key` atraviesa las DOS redes y
 * acaba en claro en la tabla de más retención y más lectores del sistema.
 *
 * Se borran en vez de sustituirse por `'[REDACTED]'` a propósito: un marcador
 * confirmaría que el campo existe y cambió, que ya es más de lo que un log
 * necesita filtrar sobre un secreto.
 */
export function redact<T extends Record<string, any> | null | undefined>(
  state: T,
  extra: (string | RegExp)[] = []
): T {
  if (!state || typeof state !== 'object') return state
  return walk(state, extra, 0, new Set<object>(), { left: MAX_NODES }) as T
}

/**
 * `path` contiene los contenedores del camino ACTUAL de recursión, no todos los
 * ya visitados. La distinción importa: un objeto referenciado dos veces no es un
 * ciclo, y tratarlo como tal lo redactaba en su primera aparición y lo dejaba
 * intacto en la segunda — que es la que acaba en el log. Por eso se añade antes
 * de bajar a los hijos y se quita al subir.
 *
 * El coste de re-recorrer una referencia compartida está acotado por MAX_DEPTH.
 */
function walk(
  value: any,
  extra: (string | RegExp)[],
  depth: number,
  path: Set<object>,
  budget: { left: number }
): any {
  if (!isPlainContainer(value)) return value

  // Los tres bordes en los que no se puede garantizar nada sobre el contenido.
  // Un ciclo VERDADERO corta aquí; una referencia compartida no, porque `path`
  // solo contiene el camino actual.
  if (depth >= MAX_DEPTH || path.has(value) || budget.left <= 0) return UNINSPECTED

  budget.left -= 1
  path.add(value)

  try {
    if (Array.isArray(value)) {
      let touched = false
      const out = value.map((item) => {
        const next = walk(item, extra, depth + 1, path, budget)
        if (next !== item) touched = true
        return next
      })
      return touched ? out : value
    }

    let touched = false
    const out: Record<string, any> = {}
    for (const [key, item] of Object.entries(value)) {
      if (isRedactedFieldName(key, extra)) {
        touched = true
        continue
      }
      const next = walk(item, extra, depth + 1, path, budget)
      if (next !== item) touched = true
      out[key] = next
    }

    // Devolver el mismo objeto si no cambió nada evita copiar en el caso común.
    return touched ? out : value
  } finally {
    path.delete(value)
  }
}
