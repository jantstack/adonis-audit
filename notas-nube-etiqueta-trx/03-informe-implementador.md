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

---

## Ronda C1 (correcciones tras la auditoría `04-auditoria.md`)

- **Papel:** implementador, ronda de correcciones. **Modelo:** opus. Base: `fc4c632` (código en `ceb1011`). Árbol SIN
  commitear. Tras el reinicio: inventario hecho (`git status` limpio, `git log` en `fc4c632`, relectura del manager y del spec).
- Decisión de José aplicada: **opción (a)**.

### Por hallazgo
| Hallazgo | Estado | Comprobación previa |
|---|---|---|
| C1 | **Hecho** | Reproducido en rojo en sqlite-file, PG y MySQL (`log` exterior terminaba bien; fila interior perdida). El auditor tenía razón. |
| M2 | **Hecho** | Reproducido en rojo en sqlite-file, PG y MySQL (lanzaba `E_AUDIT_LABEL_INTERLEAVED`). El auditor tenía razón. |
| A1 | **Hecho** | Reproducido: cuelgue (5 s) en sqlite y sqlite-file. En PG/MySQL el cuelgue deja el proceso vivo por los sockets: lo corté por PID y borré sus bases (ver limpieza). El auditor tenía razón. |
| M1, B1, B2, B3 | **Hecho** (README y CHANGELOG) | B1 confirmado por el criterio 4 (en SQLite/MySQL se queda `'tragado'`); B2 confirmado leyendo `log()` (el chequeo va antes de `resolveActor()` y `builder.by()`); B3 confirmado (sentencias por `trxClient.query`). |
| B4 | **Hecho en parte** | `bootApp` borra la base/fichero si `app.boot()` (o el `PRAGMA`) falla tras crearla (deducido, sin test: no hay forma limpia de forzar el fallo); la red de salida de `bin/test.ts` borra el directorio de sqlite-file en un cuelgue (ejecutado con un mutante colgante: 0 directorios restantes) y avisa del nombre de la base PG/MySQL que queda. Un cuelgue en PG/MySQL sigue dejando la base. |
| B5 | Anotado | Ya declarado en el CHANGELOG. |

### Diseño tal como queda
1. **Dueño del SQL:** cada `log()` corre bajo una marca propia en un `AsyncLocalStorage` (`activeOwner`): su
   `ActorLabelContext`, o un objeto vacío si no resuelve etiqueta. El resolutor, `fn` y las sentencias del savepoint
   corren bajo la marca de su resolución. El listener marca un savepoint como «con SQL ajeno» cuando la consulta viene
   de una marca distinta de la de la resolución que lo abrió. Así:
   - C1: el `log` lanzado dentro de `fn` lleva su propia marca ⇒ su INSERT es ajeno ⇒ si `fn` falla, `ROLLBACK TO` y el
     `log` exterior lanza `E_AUDIT_LABEL_INTERLEAVED`; si `fn` va bien, no hay `RELEASE` (sondeo `SELECT 1`) y se
     confirman las dos filas (6b sigue verde).
   - M2: dos `read` del mismo resolutor comparten marca ⇒ no hay SQL ajeno ⇒ etiqueta `null` y la fila se escribe.
   - Sustituye al criterio anterior («desciende del frame»), que era justo el que fallaba en C1 y en M2.
2. **Turno de la conexión:** cada `read` (no reentrante) lo toma al abrir y lo suelta al cerrar su savepoint. Cada
   evento con etiqueta y trx lo vuelve a tomar en la fase de escritura (`enterWritePhase()`, entre `settle()` y
   `finish()`), salvo que esté dentro del `fn` de un `read` sobre esa conexión (sería esperarse a sí mismo; ese INSERT
   ya cuenta como ajeno). Nunca durante el resolutor. Se quitaron `#turns`, `#turnHolder` y el ALS de resolución
   anterior.
   - **Criterio 5 sin retener el turno durante el resolutor:** el INSERT de un evento ya no cae en la ventana del otro
     porque la escritura también espera el turno; ese turno solo espera `read` ya abiertos de otros eventos (código del
     usuario dentro de `fn`), nunca al resolutor. Con el mutante «sin turno de escritura» el criterio 5 vuelve a rojo
     (1 `RELEASE` de 2).
   - Riesgo restante (PROVISIONAL, deducido): la fase de escritura incluye los sinks; un sink que hiciera `audit.log`
     con `read` sobre la misma trx y lo esperara se colgaría. Los sinks no reciben trx; no lo probé.

### Test → rojo visto → modos
| Test (`tests/actor_label.spec.ts`, grupo «ronda C1») | Rojo antes del arreglo | Verde después |
|---|---|---|
| C1 (el llamante revierte): lanza `E_AUDIT_LABEL_INTERLEAVED`, sin filas de ninguno de los dos eventos | sqlite, sqlite-file, pg, mysql | 4 modos |
| C1 (el llamante confirma igualmente): ni fila exterior ni interior, trx sana, error recibido | sqlite, sqlite-file, pg, mysql | 4 modos |
| M2: no lanza, etiqueta `null`, fila escrita | sqlite, sqlite-file, pg, mysql | 4 modos |
| A1: caché compartida en `Promise.all`, plazo de 5 s en el propio test | sqlite, sqlite-file (cuelgue); en pg/mysql también colgó (proceso cortado) | 4 modos |

### Mutantes (a mano, uno a uno, restaurados con `cmp` OK)
| Mutante | Test que cae | Modo | Error visto |
|---|---|---|---|
| nuevo: sin marca propia por `log` | C1 | sqlite-file, pg, mysql | `el ROLLBACK TO se llevó la fila del log interior…: expected true to be false` |
| nuevo: lo ajeno por descendencia de frame (regla vieja) | M2 | sqlite-file, pg | `todo el SQL era del propio resolutor: expected false to be true` |
| nuevo: turno retenido desde el primer `read` hasta escribir | A1 | sqlite (y sqlite-file) | cuelgue 5 s (la red de `bin/test.ts` lo pone rojo) |
| nuevo: sin turno de escritura | criterio 5 | sqlite | `tantos RELEASE como SAVEPOINT: expected [ Array(1) ] … 2 but got 1` |
| sin cola | criterio 5 | sqlite | `expected [] … 2 but got +0` |
| sin cola hija | 6b | sqlite | cuelgue 5 s |
| con ajenas y fallo no lanza | cara 2 | sqlite | `expected true to be false` |
| con ajenas hace RELEASE | cara 1 | pg / sqlite | `la escritura de la hermana se confirma: expected false…` / `no se libera…: … +0 but got 1` |
| el manager no espera los `read` | «el manager espera…» | sqlite | **razón distinta:** `expected 'apresurado' to equal null`. Ahora el turno de escritura también impide que la fila caiga dentro del savepoint, así que la fila sobrevive y cae la afirmación de la etiqueta. Sigue rojo; la fila queda doblemente protegida. |
| sin sondeo | «fallo tragado…» | pg | `en PG la subtransacción quedó abortada…: expected true to be false` |

«Sin ALS de resolución» ya no existe como tal: ese ALS se sustituyó por la marca de dueño, y su mutante equivalente es
«sin marca propia». El test «reentrada desde el resolutor» sigue verde en los 4 modos.

### Cifras (en serie)
| Puerta | Resultado |
|---|---|
| `npm run typecheck` | limpio |
| `npm test` | 93 passed + 1 skipped (94) |
| `npm run test:sqlite-file` | 94/94 |
| `npm run test:pg` | 94/94 |
| `npm run test:mysql` | 94/94 |
| `npm run build` | exit 0 (`build/` ignorado; lo borré después) |
| `npm run check:purity` | ✔ |
Tras el último cambio (`bin/test.ts`) repetí typecheck, los cuatro modos y build: mismas cifras.

### Asserts propios cambiados
Ninguno. Solo se añadieron 4 tests; ninguna línea de los tests de la pasada anterior se borró ni se cambió
(`git diff tests/actor_label.spec.ts` sin líneas `-`). Ningún assert de la 1.0.0 cambia.

### PROVISIONAL
- La marca de dueño por `log()` (punto 1) y el turno de escritura (punto 2), con el riesgo de los sinks.
- Un `log` sin resolutor lanzado dentro de `fn` también cuenta como ajeno (mismo razonamiento que C1).
- Limitación heredada: el ALS se pierde si el trabajo sale por otro contexto asíncrono (p. ej. un callback de un
  emisor externo); entonces el SQL sin marca cuenta como ajeno, que es el lado conservador.

### Ejecutado frente a deducido
- Ejecutado: todo lo de las tablas, en los modos indicados; los rojos previos de C1, M2 y A1 en los motores indicados.
- Deducido: la rama de B4 que borra la base si falla `app.boot()`; el riesgo de los sinks; el job de CI (no se tocó).

### Limpieza
- Los rojos de A1 en PG y MySQL (con el código viejo) dejaron un proceso colgado. Lo paré por PID (1193 y 1197) y
  borré sus bases `audit_test_6781666d` (PG) y `audit_test_3150213a` (MySQL). Dos directorios `/tmp/audit-sqlite-*`
  de los rojos colgados en sqlite-file eran míos y los borré.
- Final: cero bases `audit_test_%` en PG y MySQL, cero `/tmp/audit-*`, ningún proceso `bin/test.ts` vivo.

---

## Ronda C1-2 (modelo: opus)

Partida: HEAD 626dae7 (código de 9b8e6d3), árbol limpio. Distingo **EJECUTADO** de **LEÍDO/DEDUCIDO**.

### N1 — `activity().log()` y `write()` dentro de `fn` (EJECUTADO)
- `src/audit_manager.ts:482`: todo `write()` corre bajo una marca propia (`activeOwner.run({}, …)`). Dentro de `fn`, su
  fila es SQL ajeno, entre por `log()`, `activity()` o `write()`. La escritura final del propio `log()` cae fuera de sus
  savepoints (ya cerrados por `settle`): no le afecta; sí es ajena para un `read` abierto de otro evento.
- Tests `tests/actor_label.spec.ts:844` (bucle: `activity().log()` y `write()`).
- Rojo contra 9b8e6d3 (sqlite `:memory:`), los dos: `AssertionError: el ROLLBACK TO se llevó la fila interior: no
  puede callarse: expected true to be false`.

### N2 — turno solo con `read` pendiente, suelto antes de los sinks (EJECUTADO)
- `:71` `ConnectionState.reads`; `:86` contador global `pendingReads` (atajo sin `acquireConnection`);
  `:248/:267` alta y baja en `#readInSavepoint` (desde que pide turno hasta que lo suelta).
- `:152` `takeWriteTurn`: sin trx, sin `read` pendiente en la conexión, o dentro de `fn` de un `read` sobre ella ⇒
  no espera. `:485` cubre solo `store.write` y se suelta en `finally` antes de los sinks.
- Retirados `enterWritePhase`, `#done` y `#finished`; `finish()` solo cierra el ctx.
- Ahora el turno lo toma toda escritura con trx, también sin resolutor o por `activity()`, cuando hay un `read`
  pendiente.
- Tests: `:862` (sink + `audit.log` con la misma trx, resolutor de un argumento, plazo 5 s), `:894` (`read` de otro
  evento abierto; sink que registra con `read`), `:939` (dos escrituras sin `read` coordinadas por el store).
- Rojo contra 9b8e6d3: los tres `✖ (5s)` por `withinMs` y después «el proceso salió sin que la suite terminara».
- Intercalación `SAVEPOINT B → INSERT A → fallo de B`, `:974`, 3 variantes: A sin resolutor, con resolutor sin
  `read`, con `read`. Contra 9b8e6d3 «A sin resolutor» terminaba con la fila de A perdida y B lanzando
  Interleaved (no silencioso). Con N2 A espera al `read` de B.
- **Carrera** (`:1027`): A pasa la comprobación con 0 `read`, B abre su savepoint, el INSERT de A cae en la ventana.
  - Si B falla: B lanza `E_AUDIT_LABEL_INTERLEAVED`; A ya había terminado bien y su fila se va con el rollback que el
    llamante debe hacer.
  - Si B termina bien: queda sin RELEASE con sondeo (cara 1, test existente; no repetido para la carrera: DEDUCIDO).
- 1.0.0 comparado solo LEYENDO: allí no había turnos; sinks y stores reentrantes no esperaban a nadie.

### Mutantes (EJECUTADOS; restaurados con `cp` + `cmp` ok)
- Nuevos:
  - `write_sin_marca` muere en los 2 tests N1.
  - `turno_retenido_sinks` muere en `:894` (primer rojo; los siguientes son cascada del cuelgue con pool 1/1).
    `:862` NO lo mata: sin `read` pendiente no hay turno.
  - `turno_sin_read` muere en `:939`.
- Anteriores que siguen muriendo: `sin_savepoint`, `siempre_rollback_to`, `nombre_fijo`, `sin_cola`,
  `read_undefined`, `supports_despues`, `knex_transaction`, `ajenas_release`, `ajenas_no_lanza`, `no_espera`
  (ahora por la etiqueta), `sin_reentrada`, `ajeno_por_descendencia`, `sin_turno_escritura` (patrón nuevo; muere en
  criterio 5) y `sin_sondeo` (en PG, filtrado).
- **Sobrevive `sin_marca_propia`** (la marca de `log()`). Lo di por equivalente (DEDUCIDO) y **era un error**: el
  segundo reataque encontró un caso que lo distingue. Ver «Corrección M-A»: el test B-A lo mata.
- Obsoletos: `turno_resolutor` y `sin_reentrada_resolutor` (el código que mutaban ya no existe).

### Docs (N3, N4, N5)
- README `:195-216`, `:233` y CHANGELOG `:47-56`, `:83`, `:96`: la caché compartida no bloquea salvo si se espera
  DENTRO de `fn` algo de otro evento (N3: LEÍDO de 06, no re-ejecutado). Un `fn` que no termina bloquea los `read` y
  las filas de esa trx (N4). Las escrituras del resolutor concurrentes con un `read` suyo que falla pueden
  deshacerse (N5: DEDUCIDO). «Pays nothing» queda acotado: solo espera si hay un `read` pendiente de otro evento.

### Puertas (EJECUTADAS, en serie)
| Puerta | Resultado |
|---|---|
| typecheck | ok |
| `:memory:` | 102 + 1 skipped |
| sqlite-file | 103/103 |
| PG | 103/103 |
| MySQL | 103/103 |
| build | ok (`build/` borrado) |
| purity | ok |

Limpieza: sin BDs `audit_test_%`, sin `/tmp/audit-*` y sin procesos de test.

Incidencia: una vez lancé por error 7 ejecuciones `:memory:` en paralelo. Ninguna dejó BD ni proceso.

Ningún assert existente cambió: el diff del spec solo añade líneas. Formato: el repo no tiene configuración de
prettier y HEAD no está formateado con la por defecto; no formateé.

---

## Corrección M-A (modelo: opus)

Partida: `d68f637`. Lo marcado EJECUTADO se corrió; lo DEDUCIDO solo se razonó.

### M-A — estado por transacción raíz (EJECUTADO)

**Arreglo elegido: clave por transacción raíz.** Es el cliente knex de la raíz, que ya calcula
`rootTransactionClient`; no se usa la conexión física. Lo prefiero a `isCompleted` por tres motivos:
- Cierra también el `read` de `trx2`, que con la clave por conexión se colgaba igual.
- No depende de cuándo knex marca la trx como completada.
- Elimina el contador global `pendingReads`: la búsqueda es síncrona y sin `acquireConnection`, así que no queda
  nada global que un `fn` colgado deje mayor que 0.

Cambios en `src/audit_manager.ts`:

| Línea | Cambio |
|---|---|
| `:92` | `transactions` sustituye a `connections` |
| `:159-161` | `takeWriteTurn` busca el estado de la raíz |
| `:248` | `#readInSavepoint` usa la raíz como clave |
| `:257`, `:275` | alta y baja de `state.reads` |

Los savepoints siguen yendo por `conn`. Las anidadas de Lucid y los savepoints de knex comparten raíz
(`transactor.parentTransaction`), así que comparten estado. Los tests de anidada, intercalación y carrera siguen verdes.

Test `tests/actor_label.spec.ts:1097`, con plazo de 5 s:
- Escenario: un `fn` que no termina en `trx1`, después `rollback` de `trx1`. `trx2` se fuerza sobre la MISMA conexión
  física (pool 1/1 en `:memory:`; en los demás se abren trx hasta que una cae en ella).
- En `trx2` terminan tres `log`: sin resolutor, con resolutor de un argumento y con `read`.
- Rojo contra `d68f637` en `:memory:` y en PG: `Error: M-A segunda trx: no terminó en 5000 ms (¿colgado?)`.

### B-A — `sin_marca_propia` no es equivalente (EJECUTADO)

Test `:1154`: un `log` interior cuyo resolutor de un argumento escribe con la trx y cuyo store lanza sin SQL; `fn` lo
atrapa y después falla. El `log` exterior lanza `E_AUDIT_LABEL_INTERLEAVED`.

### Mutantes (`:memory:`; restaurados con `cmp` ok)

| Mutante | Lo mata | Mensaje / nota |
|---|---|---|
| `clave_por_conexion` | M-A | el mismo rojo |
| `sin_marca_propia` | B-A | `el ROLLBACK TO se llevó la escritura del resolutor interior: no puede callarse` |
| `write_sin_marca` | los 2 N1 | |
| `turno_retenido_sinks` | `:894` (N2) | |
| `turno_sin_read` | `:939` (N2) | patrón actualizado |

### Docs (EJECUTADO)

README `:204-208` y CHANGELOG `:55-59`. Un `fn` que no termina deja pendiente su `audit.log()` y bloquea los
`read` y las filas de esa transacción y sus anidadas mientras vive. Tras el commit o el rollback, otra trx sobre la
misma conexión no se ve afectada.

### Puertas (EJECUTADAS, en serie)

| Puerta | Resultado |
|---|---|
| typecheck | ok |
| `:memory:` | 104 + 1 omitido |
| sqlite-file | 105/105 |
| PG | 105/105 |
| MySQL | 105/105 |
| build | ok |
| purity | ok |

Limpieza: sin BDs, sin `/tmp/audit-*` y sin procesos de test. Ningún assert existente cambió.

### DEDUCIDO

- El M-A no se re-ejecutó contra `d68f637` en sqlite-file ni en MySQL (lo comprobó el auditor).
- El estado de una raíz terminada con un `fn` colgado queda en el WeakMap hasta que se libera; no afecta a nadie más.

---

## Corrección M-B (modelo: opus)

Partida: `da52f5b`. Todo lo de esta sección está EJECUTADO.

### Arreglo (`src/audit_manager.ts`)

- `:162` `takeWriteTurn`: con una trx sin `knexClient` no hay turno, y la fila llega al store como en 1.0.0.
- `:244` `#readInSavepoint`: con una trx así, `ctx.read`:
  - NO corre `fn`;
  - pone `rolledBack`;
  - rechaza con un `Error` claro («ctx.read necesita una transacción de Lucid (con `knexClient`)…»).

  Es decir, falla como cualquier `read`: la etiqueta queda en `null` aunque el resolutor se trague el error, y el `log`
  sigue.

### Tests (`tests/actor_label.spec.ts:1206`)

Dos tests, con `MemoryTxStore` y una trx `{}`:
1. `write()` y `log()` (sin resolutor y con resolutor de un argumento) entregan la fila al store.
2. `ctx.read` sobre esa trx falla como cualquier `read`.

Rojo de los dos contra `da52f5b`: `TypeError: Cannot read properties of undefined (reading 'parentTransaction')`.

### Mutantes (`:memory:`, restaurados con `cmp` ok)

| Mutante | Resultado |
|---|---|
| `sin_guarda_knex` | lo matan los 2 tests |
| `sin_guarda_read` | lo mata el test 2: «un error claro, no un TypeError opaco» |

### Puertas (en serie)

| Puerta | Resultado |
|---|---|
| typecheck | ok |
| `:memory:` | 106 + 1 omitido |
| sqlite-file | 107/107 |
| PG | 107/107 |
| MySQL | 107/107 |
| build | ok |
| purity | ok |

Limpieza: sin BDs, sin `/tmp/audit-*` y sin procesos de test.

Ningún assert existente cambió. No toqué la documentación.
