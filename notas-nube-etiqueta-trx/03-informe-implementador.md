# Informe del implementador · Lote E1 (adonis-audit 1.1.0)

- **Papel:** implementador. **Modelo:** opus.
- **Base:** `nube/etiqueta-trx` sobre `96d1701`. Árbol con cambios SIN commitear (los commits los hace el coordinador).
- **Motores:** PG 18 (`nube-pg18`) y MySQL 8.4 (`nube-mysql84`) ya levantados; no se tocaron contenedores ni daemon.

## Cifras

| Puerta | Partida (medida) | Final (medida) |
|---|---|---|
| `npm run typecheck` | limpio | limpio (incluye el fixture de tipos) |
| `npm run build` | — | exit 0; `build/` ignorado por git (`git check-ignore build`); borrado después |
| `npm run check:purity` | — | ✔ |
| `npm test` (sqlite `:memory:`) | 70/70 | 89 passed + 1 skipped (90) |
| `npm run test:sqlite-file` | no existía | 90/90 |
| `npm run test:pg` | no existía | 90/90 |
| `npm run test:mysql` | no existía | 90/90 |

Los 70 tests existentes, con solo el harness nuevo (antes de añadir ninguno), pasaron 70/70 en los cuatro modos.
El skip es el criterio 2 en `:memory:` (motivo en el test: pool 1/1, el mutante esperaría 60 s).

## Ficheros tocados

`src/audit_manager.ts`, `src/types.ts`, `src/errors.ts`, `index.ts`; `bin/test.ts`, `tests/helpers/app.ts`,
`tests/migration_stub.spec.ts`; nuevos `tests/actor_label.spec.ts` y `tests/types/actor_label_compat.ts`;
`package.json`, `package-lock.json` (1.1.0 + `pg@8.23.0` y `mysql2@3.24.2` exactos, las de adonis-authz);
`.github/workflows/ci.yml` (job `engines`), `README.md`, `CHANGELOG.md` (nuevo). Nada fuera de la lista.
`ActivityBuilder`, sinks, `src/auditable.ts` y la fila: sin cambios.

## Lista cerrada de tests existentes tocados

- `tests/migration_stub.spec.ts`: las dos lecturas `PRAGMA table_info` pasan a `tableColumns(table)`, que sigue
  usando `PRAGMA` en SQLite e `information_schema` en PG/MySQL. **Ningún assert cambia** (comprobado con
  `git diff … | grep assert`: vacío).
- Ningún otro test existente se tocó. (`bin/test.ts` y `tests/helpers/app.ts` son harness.)

## Diseño final (tal como quedó en el código) y diferencias con el D-14 corregido

Se cumplen los 7 puntos. Diferencias, todas **PROVISIONALES**:

1. **Sentencias del savepoint por `trxClient.query(conn, sql)`** (el cliente knex de la trx) y no por `trx.rawQuery`.
   Motivo: knex emite `query` de forma síncrona justo antes de entregar al driver; así la decisión «¿hubo SQL
   ajeno?» y la emisión del `RELEASE` van en el mismo tick, sin un `await` por el que se cuele una consulta del
   llamante (con `rawQuery` hay un `await ensureConnection` en medio).
2. **El listener `query` va en el cliente de la transacción RAÍZ** (subiendo por `parentTransaction`), no en el de
   la trx del evento: las anidadas reenvían hacia arriba, así que se ve también el SQL de la exterior y de las
   hermanas cuando el evento se registra con una anidada.
3. **El evento retiene el turno de la conexión hasta escribir su fila**, no solo durante el `read`. Sin esto, en el
   criterio 5 el INSERT de auditoría del primer `log` caía dentro de la ventana del segundo y contaba como ajeno
   (visto en rojo: 1 `RELEASE` de 2). Con un fallo, eso habría sido un `E_AUDIT_LABEL_INTERLEAVED` espurio.
4. **Reentrada también a nivel de resolución**: un `AsyncLocalStorage` de la resolución en curso; un `log` lanzado
   desde el resolutor (fuera de `fn`, después de un `read`) va detrás de los `read` del evento que tiene el turno en
   vez de esperar a la cola de la conexión (que sería esperarse a sí mismo; visto colgado antes del arreglo).
5. **Sondeo `SELECT 1` en «éxito con ajenas»** antes de dejar el savepoint abierto. Hueco hallado: en PG, si `fn` se
   traga su error con una hermana intercalada, no hay `RELEASE` que lo delate; con un store que no escribe por la trx,
   el `log` terminaba bien y el `COMMIT` del llamante devolvería ROLLBACK sin error (pérdida silenciosa; la parte
   del COMMIT es lo que ejecutó el revisor, aquí deducida). Con el sondeo, falla → `ROLLBACK TO` + `RELEASE` → lanza
   `InterleavedActorLabelError`. Visto en rojo en PG sin él. Coste: un viaje más solo en el caso con SQL ajeno.
6. **`rolledBack` ⇒ etiqueta `null`** aunque el resolutor capture el rechazo y devuelva un valor de reserva.
7. **`read` tras cerrar**: rechaza con un `Error` plano (no exportado), sin SQL.
8. Con SQL ajeno y fallo se hace `ROLLBACK TO` + `RELEASE` y luego se lanza, literal del D-14.
9. Error nuevo: `InterleavedActorLabelError` (`E_AUDIT_LABEL_INTERLEAVED`, 500, `cause` = error de la lectura) en
   `src/errors.ts`, exportado en `index.ts`. Tipo `AuditActorLabelContext` en `src/types.ts`, exportado en
   `index.ts` y por `/types`.
10. Harness: `bin/test.ts` convierte en rojo una salida con código 0 sin que Japa termine (un caso colgado sin
    timers vivos sale 0 en silencio; lo vi con dos mutantes). Límite: en ese caso no corre el teardown y una base
    PG/MySQL quedaría huérfana.

## Criterio → test → modos (todos ejecutados en los cuatro modos salvo lo indicado)

| Criterio | Test (`tests/actor_label.spec.ts` salvo el 1) | Modos |
|---|---|---|
| 1 | `tests/types/actor_label_compat.ts` (typecheck) + «un resolutor de un argumento (1.0.0)…» | tsc / 4 |
| 2 | «criterio 2: … filas NO confirmadas» | sqlite-file, pg, mysql (skip en sqlite) |
| 3 | «criterio 3: … (22P02 en PG)» (PG: uuid mal formado; resto: tabla inexistente) | 4 |
| 4 | «criterio 4: … se TRAGA el error dentro de `fn`» | 4 |
| 5 | «criterio 5: dos `log` con Promise.all…» (+ tantos RELEASE como SAVEPOINT) | 4 |
| 6a / 6b | «criterio 6a…», «criterio 6b…», «reentrada desde el resolutor…» | 4 |
| 7a / 7b | «criterio 7a…», «criterio 7b…» | 4 |
| 8 | «criterio 8…» | 4 |
| 9 cara 1 / cara 2 | «cara 1…», «cara 2…» (datos: muerde en PG; registro de SQL: muerde en todos) | 4 |
| 9 bis | «fallo tragado dentro de `fn` con una hermana intercalada…» | 4 (PG lanza; resto confirma) |
| 10 (nombre) | «criterio 10: … nombre ÚNICO y seguro» | 4 |
| ráfaga | «dos trx con el pool lleno…» (conexión propia de fichero, WAL, pool 2, 2 s) | 4 |
| extra | «el manager espera los `read` pendientes…», «un `read` después de cerrar…», «fallo al ABRIR…», «fallo en el ROLLBACK TO…» | 4 |

## Mutantes (aplicados a mano en `src/audit_manager.ts`, uno a uno, restaurados con `cmp` OK; última pasada sobre el código final)

| Mutante | Test que cae | Modo | Error visto |
|---|---|---|---|
| sin savepoint | criterio 3 | pg | INSERT de activity_logs: `current transaction is aborted` (25P02) |
| siempre ROLLBACK TO | cara 1 | sqlite (y pg) | `la escritura de la hermana se confirma: expected false to be true` |
| nombre fijo | criterio 10 | sqlite | `expected 'audit_lbl' to not equal 'audit_lbl'` |
| sin cola | criterio 5 | sqlite | `tantos RELEASE como SAVEPOINT: expected [] … length of 2` |
| `ctx.read` pasa `undefined` con trx | ráfaga | sqlite | `expected [ null, null ] to have the same members as [ 'Primera', 'Segunda' ]` (2 s) |
| ídem | criterio 2 | sqlite-file, pg, mysql | `expected null to equal 'Aún Sin Confirmar'` |
| `supportsTransactions` después | criterio 8 | sqlite | `el resolutor no llegó a invocarse: expected 1 to equal +0` |
| `trx.transaction()` de knex | criterio 6a | sqlite, pg | `log con una anidada abierta: no terminó en 5000 ms` |
| con ajenas hace RELEASE | cara 1 | pg | `la escritura de la hermana se confirma: expected false to be true` (pérdida silenciosa real) |
| ídem | cara 1 | sqlite | `con consultas ajenas no se libera…: expected [ Array(1) ] … +0` |
| con ajenas y fallo no lanza | cara 2 | sqlite (y pg) | `el log no puede terminar bien…: expected true to be false` |
| el manager no espera los `read` | «el manager espera…» | sqlite | `la fila de auditoría no la deshace…: expected null to not equal null` |
| extra: sin sondeo | «fallo tragado…» | pg | `en PG la subtransacción quedó abortada…: expected true to be false` |
| extra: sin cola hija (reentrada) | criterio 6b | sqlite | cuelgue (5 s); el proceso sale por la red de `bin/test.ts` |
| extra: sin ALS de resolución | «reentrada desde el resolutor…» | sqlite | cuelgue (5 s) |

Guion y salidas: `/tmp/claude-0/s/830939000156/scratchpad/impl-e1/` (`mutate.py`, `run_mutant.sh`, `mutantes_final.txt`).

## Visto en rojo y no

- **Rojo antes de implementar:** typecheck (fixture y spec: TS2305/TS2322); en ejecución, 12 casos: 7a, 4, 5, nombre,
  6a, 6b, 8, abrir, ROLLBACK TO, cara 1, cara 2, ráfaga. Criterio 5 volvió a rojo con la primera implementación
  (punto 3 de arriba). «Fallo tragado» rojo en PG antes del sondeo. «Reentrada desde el resolutor» rojo (cuelgue)
  antes del ALS de resolución.
- **Verdes antes de implementar, rojos solo por mutante:** criterio 3 (en sqlite pasaba trivialmente; rojo en PG con
  «sin savepoint»), «el manager espera…» (rojo con su mutante, tras endurecer el test con 150 ms de trabajo posterior),
  criterio 2 (skip en sqlite; rojo por mutante en sqlite-file/pg/mysql).
- **Nunca vistos en rojo:** «un `read` después de cerrar…» (sin mutante); 7b y el resolutor de un argumento (son de
  compatibilidad: verdes antes y después por naturaleza).

## Ejecutado frente a deducido

- Ejecutado: todo lo de las tablas, en los motores indicados.
- Deducido, sin test: la detección de SQL de la trx EXTERIOR cuando el evento se registra con una anidada (punto 2);
  que el `COMMIT` en PG con la subtransacción abortada devuelva ROLLBACK sin error (lo ejecutó el revisor); el job de
  CI `engines` (YAML validado, no lanzado en GitHub); el ejemplo del README/CHANGELOG compila con la misma forma en el
  fixture, usando `TestAccount` en lugar de `User`.

## Limpieza

- Una ejecución mía en PG quedó colgada por un fallo de mi propio test (`manager({ store: undefined })` pisaba el
  store) y la cortó el límite de tiempo; dejó `audit_test_456b24bb` y otra repetición `audit_test_130d3979`. Las dos
  eran mías (prefijo `audit_test_`) y las borré con `DROP DATABASE … WITH (FORCE)`.
- Final: cero bases `audit_test_%` en PG y en MySQL; cero `/tmp/audit-sqlite-*` y `/tmp/audit-rafaga-*`; ningún
  proceso de tests mío vivo (los `bin/test.ts … guard_surface` que corren son de adonis-authz; no se tocaron).

## Nada obliga a parar

No hay ninguna trx del llamante que se rompa en silencio en los casos probados. El residuo declarado (concurrencia
sobre la misma trx) queda en el README y el CHANGELOG, y en cada cara el paquete o confirma lo del llamante o lanza.
