# 08 — Segunda ronda de C1 (C1-2): entrega

Fecha: 2026-12-07/08. Encargo: `2c-adonis-audit-ronda-C1-segunda` (José: SÍ a la recomendación de
`07-entrega.md`). Rama `nube/etiqueta-trx`. Código final: **`ac4b665`**. Sin publicar, sin tags, sin
fusiones, sin PR.

## Modelos

| Papel | Modelo |
|---|---|
| Implementador (el mismo de E1, continuado) y sus correcciones | opus |
| Reataques 2, 3 y comprobación final (el mismo auditor, continuado), solo lectura | opus |
| Coordinación | la sesión de nube |

## Qué cambia para quien usa el paquete

- Cualquier fila de auditoría escrita dentro del `fn` de `ctx.read` —por `log()`, `activity().log()`,
  `write()` o el mixin—, si `fn` falla después, hace que el `log` exterior lance
  `E_AUDIT_LABEL_INTERLEAVED`. Ninguna se pierde en silencio (decisión (a) de José, ahora en todas las
  puertas).
- Un sink que llama a `audit.log` con la misma transacción no se cuelga (como en 1.0.0).
- Un `fn` que no termina bloquea solo su transacción y sus anidadas mientras viva; no a la siguiente
  transacción que reutilice la conexión del pool.
- Quien no usa `ctx.read`: mismo comportamiento que 1.0.0, también con un store propio y una trx que no
  es de Lucid.

## Commits de la ronda

| Commit | Qué |
|---|---|
| `d68f637` | N1 (marca propia en `write()`), N2 (turno solo con `read` pendiente, cubre solo `store.write`), docs N3–N5 |
| `da52f5b` | M-A: estado por transacción raíz, no por conexión física; se retira el contador global. B-A: test |
| `ac4b665` | M-B: guarda para trx sin `knexClient` |

Detalle en `03-informe-implementador.md`, secciones «Ronda C1-2», «Corrección M-A» y «Corrección M-B».

## Tests rojos vistos antes de cada arreglo

- N1 (`activity()` y `write()`), contra `9b8e6d3`: «el ROLLBACK TO se llevó la fila interior: no puede
  callarse».
- N2 (tres tests con plazo), contra `9b8e6d3`: colgados a los 5 s.
- M-A, contra `d68f637` (`:memory:` y PG): «M-A segunda trx: no terminó en 5000 ms».
- M-B, contra `da52f5b`: `TypeError: Cannot read properties of undefined (reading 'parentTransaction')`.

Mutantes nuevos, todos muertos: `write_sin_marca`, `turno_retenido_sinks`, `turno_sin_read`,
`clave_por_conexion`, `sin_guarda_knex`, `sin_guarda_read`; `sin_marca_propia` vuelve a morir (test B-A).
Los previos siguen muriendo; `turno_resolutor` y `sin_reentrada_resolutor` quedaron obsoletos (su código
ya no existe). Ningún assert existente cambió en toda la ronda.

## Puertas

Ejecutadas por el implementador; la coordinación repitió typecheck en cada commit y `npm test` en el
último.

| Puerta | Partida (`9b8e6d3`) | `d68f637` | `da52f5b` | `ac4b665` |
|---|---|---|---|---|
| typecheck | limpio | limpio | limpio | limpio |
| `:memory:` | 93 + 1 omitido | 102 + 1 | 104 + 1 | 106 + 1 |
| sqlite-file | 94/94 | 103/103 | 105/105 | 107/107 |
| PG | 94/94 | 103/103 | 105/105 | 107/107 |
| MySQL | 94/94 | 103/103 | 105/105 | 107/107 |
| build | ok | ok | ok | ok |
| purity | ok | ok | ok | ok |

Partida de E1 (1.0.0): 70/70.

## Hallazgos de los reataques de esta ronda

| Reataque | Sobre | CRÍTICO | ALTO | MEDIO | BAJO |
|---|---|---|---|---|---|
| 2 | `9b8e6d3..d68f637` | 0 | 0 | 1 (M-A) | 1 (B-A) |
| 3 | `d68f637..da52f5b` | 0 | 0 | 1 (M-B) | 0 |
| Comprobación final | `da52f5b..ac4b665` | 0 | 0 | 0 | 0 |

- **M-A** (regresión de `d68f637`): un `fn` que no termina dejaba la conexión del pool envenenada y colgaba
  el `log` de la transacción siguiente, aunque no usara `ctx.read`. **Cerrado** en `da52f5b`.
- **B-A**: el mutante `sin_marca_propia` no era equivalente. **Cerrado** (test).
- **M-B** (regresión de `da52f5b`): una trx sin `knexClient` hacía lanzar `write()` y `log()`.
  **Cerrado** en `ac4b665`.

Estado de lo anterior: N1 cerrado (ejecutado en sqlite-file, PG, MySQL; todas las puertas de escritura;
sin falsos positivos); N2 cerrado (la carrera, en sus dos ramas, ejecutada en los cuatro modos: si B
falla, B lanza; si B termina bien, quedan las dos filas y la trx sigue sana); N3, N4, N5 declarados en
README y CHANGELOG. C1, A1, M2, B1–B3 cerrados; M1, B5 declarados; B4 parcial.

D-14 queda: savepoint crudo; SQL ajeno por marca de evento (en `log()` y en `write()`); sin `RELEASE` con
SQL ajeno; sondeo `SELECT 1`; lanzar con SQL ajeno y fallo; turno solo con `read` pendiente y solo sobre
`store.write`; estado por transacción raíz.

Veredicto final del auditor: **se puede publicar**. «¿Esto resuelve lo que José pretendía?» — **Sí.**

## Aplicado sin firma

- «N2: turno solo si la conexión tiene estado de `read`, suelto antes de los sinks» → aplicado como
  «solo si hay un `read` pendiente en esa transacción; cubre solo `store.write`» (matiz del implementador;
  la carrera que abre se ejecutó y no pierde nada).
- «M-A: ¿se corrige en esta ronda?» → sí: estado por transacción raíz (regresión de la propia ronda).
- «M-B: ¿se corrige en esta ronda?» → sí: guarda de `knexClient` (regresión de la propia ronda).
- «`ctx.read` con una trx sin `knexClient`» → falla como cualquier `read` (etiqueta `null`, el `log`
  sigue). No está en README ni en CHANGELOG.

## Lo que no se ejecutó

- Tras `ac4b665`, las suites completas las pasó solo el implementador; el auditor repitió sondas, no
  suites ni mutantes.
- PG tragándose `25P02` con las puertas nuevas de N1: deducido, no ejecutado en esta ronda.
- Un store que, desde dentro de `store.write`, llama a `audit.log` con `read`: deducido que se cuelga; uso
  inusual, no declarado.
- El CI de GitHub (job `engines`) no se ha visto correr.
- No hay configuración de prettier en el repo: los ficheros tocados no se formatearon.

## Lo que queda para José

- Revisar la rama y fusionar.
- Decidir si README/CHANGELOG mencionan el caso `ctx.read` con trx que no es de Lucid.
- Etiquetar y publicar 1.1.0.
