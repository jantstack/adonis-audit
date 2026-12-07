# 06 — Ronda C1 y su reataque

Fecha: 2026-12-07. Encargo: `2b-adonis-audit-ronda-C1` (José decide C1: opción (a)).

## Modelos

| Papel | Modelo |
|---|---|
| Implementador de la ronda (el mismo de E1, continuado) | opus |
| Reataque, solo lectura | opus |
| Coordinación | la sesión de nube |

## Qué hizo la ronda (commit `9b8e6d3`)

Detalle del implementador en `03-informe-implementador.md`, sección «Ronda C1». Resumen:

- **C1 (opción (a), con firma):** un `log` con trx lanzado dentro del `fn` de `ctx.read`, si `fn` falla
  después, cuenta como SQL ajeno y el `log` exterior lanza `E_AUDIT_LABEL_INTERLEAVED`. El «SQL propio» se
  decide ahora por una marca de dueño por evento (AsyncLocalStorage), no por «desciende del `read`».
- **M2:** dos `read` del mismo resolutor ya no se acusan entre sí (misma marca).
- **A1 (aplicado sin firma: «turno solo por `read` y fase de escritura» → hecho así):** el turno de la
  conexión ya no cubre el resolutor entero.
- **M1, B1, B2, B3:** README y CHANGELOG corregidos. **B4** parcial. **B5** anotado.
- 4 tests nuevos (C1 ×2, M2, A1 con plazo de 5 s), cada uno visto en rojo antes; mutantes que los tumban.
  Ningún assert existente cambió.

## Puertas (ejecutadas por el implementador; no repetidas por la coordinación)

| Suite | Antes de la ronda | Después |
|---|---|---|
| typecheck | limpio | limpio |
| `npm test` (sqlite `:memory:`) | 89 + 1 omitido | 93 + 1 omitido |
| `test:sqlite-file` | 90/90 | 94/94 |
| `test:pg` | 90/90 | 94/94 |
| `test:mysql` | 90/90 | 94/94 |
| build | ok | ok |
| `check:purity` | ok | ok |

El reataque repitió solo `actor_label.spec.ts`: 24/24 en PG, MySQL y sqlite-file.

## Reataque (opus, solo lectura, sobre `ceb1011..9b8e6d3`)

**Recuento: CRÍTICO 1 · ALTO 0 · MEDIO 2 · BAJO 2.** Veredicto: todavía no se publica.

### 🔴 N1 — C1 sigue abierto por `activity().…log()` y `manager.write()`

Comprobado ejecutando por el auditor en sqlite-file, PG y MySQL; la coordinación lo confirmó leyendo
(`src/audit_manager.ts:452-479`: `write()` no pone marca propia; `log()` sí, en `:410`).

- Precondición: dentro del `fn` de `ctx.read`, `audit.activity().making(X).queryOptions({ trx }).log()` o
  `audit.write(entry, { trx })`.
- Acción: `fn` falla después.
- Resultado: el INSERT hereda la marca del resolutor, cuenta como SQL propio, `ROLLBACK TO` lo borra, el
  `log` exterior termina bien con etiqueta `null` y el COMMIT confirma sin la fila X. Nadie lanza.
- Es el mismo caso que José decidió que debe lanzar, por la otra puerta pública de escritura.
- Arreglo mínimo propuesto: que `write()` corra bajo `activeOwner.run({}, …)` (los `read` del propio evento
  ya están cerrados cuando `log()` llega a `write()`). Más su test (rojo antes) y su mutante.

### 🟡 N2 — Regresión frente a 1.0.0: cuelgue sin plazo para quien NO usa `ctx.read`

Comprobado ejecutando en sqlite y PG, comparado con `v1.0.0` (allí termina bien).

- El turno de escritura se toma para todo evento con resolutor y trx (también con resolutor de un
  argumento) y se suelta después de los sinks (`:217-225`, `:432`, `:449`).
- Un sink que, cerrando sobre la trx, hace `audit.log(…, { trx })` espera un turno que retiene el exterior,
  y el exterior espera al sink: cuelgue eterno. Es el riesgo que el implementador marcó PROVISIONAL.
- Efecto añadido: con trx, los eventos con etiqueta serializan también sus sinks. Contradice el README
  («A resolver that never calls `ctx.read` pays nothing»).
- Arreglo mínimo propuesto: tomar el turno solo si la conexión ya tiene estado de `read`, y soltarlo tras
  `store.write`, antes de los sinks.

### 🟡 N3 — A1 residual

Comprobado ejecutando en sqlite-file y PG. Caché compartida en la que B crea la promesa de su `read` a
nivel superior y A la espera DESDE DENTRO de su `fn`: A retiene el turno, B lo espera, A espera a B.
Requiere resolutores de formas distintas. README (`:197`) y CHANGELOG (`:50`) dicen sin condición que una
caché compartida no se bloquea. Arreglo mínimo: acotar la frase y documentar «no esperes dentro de `fn`
nada que dependa de otro evento».

### ⚪ Bajos

- **N4.** Un `fn` que nunca termina bloquea a todos los eventos de esa trx (comprobado).
- **N5.** Escrituras del resolutor fuera de `fn`, concurrentes con un `read` suyo que falla, se deshacen en
  silencio (deducido; misma clase que M1; el README solo habla de lo que escribe `fn`).

### Estado de los hallazgos de la primera auditoría

| Hallazgo | Estado |
|---|---|
| C1 | Cerrado para `log()` y el mixin (8 variantes, 3 motores). **Abierto por `write()`/builder (N1).** |
| A1 | Caso original cerrado. Variante abierta (N3). |
| M1 | Declarado. Hueco N5. |
| M2 | Cerrado. |
| B1, B2, B3 | Cerrados. |
| B4 | Parcial y declarado. |
| B5 | Declarado. |

### D-14

Núcleo **confirmado** (savepoint crudo, SQL ajeno por marca, sin `RELEASE` con SQL ajeno, sondeo
`SELECT 1`, lanzar con SQL ajeno y fallo). **Corregido** en dos puntos: la marca debe ponerse en `write()`
y no solo en `log()` (N1); el turno de escritura no debe cubrir los sinks ni tomarse sin estado de `read`
(N2).

### Lo que se intentó y no se rompió

- `SAVEPOINT B → INSERT A → fallo B → ROLLBACK TO B` en `Promise.all`: el INSERT de A espera el turno y las
  dos filas quedan; con A sin actor, B lanza (declarado). Tres motores.
- El turno se libera con `E_AUDIT_LABEL_INTERLEAVED` y con un store que lanza.
- Caché con un evento que falla y con tres eventos: termina.
- Los tests de la ronda solo añaden casos; `bin/test.ts` no borra nada ajeno ni esconde un rojo.

### Lo que el reataque no revisó

Mutantes de los 4 tests nuevos (no repetidos), suites completas en los cuatro modos, el CI de GitHub.

### ¿Esto resuelve lo que José pretendía?

**Casi.** La etiqueta lee por la trx abierta, un fallo no rompe al llamante y un `log` dentro de `fn` que
luego falla ahora lanza. Pero por `activity()`/`write()` una fila se sigue perdiendo en silencio (N1), y el
turno de escritura puede colgar a quien no usa `ctx.read` (N2), contra «no cambia nada para quien no lo use».
