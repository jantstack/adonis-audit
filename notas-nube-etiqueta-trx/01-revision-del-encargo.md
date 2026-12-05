# Revisión del encargo E1 (antes de implementar)

- **Papel:** revisor del encargo, solo lectura; decide D-14. **Modelo:** opus.
- **Base:** `nube/etiqueta-trx` = `main` en `96d1701` (igual al encargo). Sin `CLAUDE.md` ni `AGENTS.md` en el repo.
- **Ejecutado por el revisor:** `npm test` 70/70, `typecheck` limpio; sondas de knex 3.3.0 contra PG 18, MySQL 8.4 y
  SQLite con bases propias ya borradas.

## Hallazgos por gravedad

### CRÍTICO 1 · La cara 1 del residuo declarado es falsa, y en PG es pérdida silenciosa
El encargo dice que el `RELEASE` de la etiqueta destruye el savepoint de la anidada hermana «y su cierre posterior
falla». Ejecutado (`SAVEPOINT lbl` → `trx.transaction()` hermana → insert → `RELEASE lbl` → `nested.commit()`):
- `nested.commit()` **termina bien**: knex se traga el error del RELEASE;
- en PG ese RELEASE fallido (`3B001`) aborta la trx entera; el `commit()` exterior termina bien con **0 filas**;
- en SQLite y MySQL los datos quedan y el savepoint se pierde sin aviso.

Es la condición de parada del encargo («escritura del llamante que se deshace sin que nadie lo sepa»). Declararlo no
basta. Corrección: sin `RELEASE` cuando hubo consultas ajenas (diseño abajo).

### ALTO 2 · Los errores que «no se tragan» sí se tragan
`read` corre dentro del resolutor; su error pasa por el `catch` de `#resolveLabel` (`src/audit_manager.ts:127-132`).
Corrección: el manager guarda los errores fatales en el ctx y los relanza tras el resolutor.

### ALTO 3 · Un resolutor que no espera a `read` pierde la fila de auditoría
`SAVEPOINT` → el manager inserta la fila → `fn` falla → `ROLLBACK TO` borra la fila → la trx confirma sin rastro. Además,
rechazo sin manejar. (Deducido.) Corrección: el manager espera `allSettled` de los `read` lanzados antes de escribir,
añade `.catch` interno y cierra el ctx (un `read` posterior rechaza sin SQL).

### ALTO 4 · Reentrada: cuelgue sin plazo
Un `read` dentro de `fn`, o un `log` dentro de `fn` sobre la misma trx, espera a la cola cuyo extremo es el propio `read`
exterior. (Deducido.)

### ALTO 5 · «nada de npm» contradice «`pg` y `mysql2` en devDeps»
Se aclara: instalar desde el registro está permitido; publicar, no.

### MEDIO
- **6. Tests existentes en PG/MySQL:** 68/70 con harness de sonda. Fallan los dos `PRAGMA table_info` de
  `tests/migration_stub.spec.ts:45` y `:64`: leer columnas por motor (cambia código del test, no asserts; va a la lista
  cerrada). Borrado de base en PG con `DROP DATABASE … WITH (FORCE)`.
- **7. Criterio 6 mal planteado.** Rehacer en 6a (con una `trx.transaction()` del llamante abierta, un `log` con `read`
  sobre la exterior termina en ≤5 s; mata el mutante «usar `trx.transaction()`») y 6b (reentrada termina en ≤5 s).
- **8. Criterio 10:** «nombre fijo» no tiene test (añadir: nombres distintos y `^[a-z][a-z0-9_]*$`); «sin cola» debe
  afirmar tantos `RELEASE` como `SAVEPOINT` y etiquetas no nulas; «sin savepoint» solo cae en PG. Indicar el modo de cada
  mutante.
- **9. Ráfaga:** el resolutor del test debe usar `client ?? db.connection('<la de prueba>')`; si no, bajo el mutante
  lee por `primary` y no hay rojo. Crea su propia conexión de fichero y corre en todos los modos.
- **10. Criterio 2 en `:memory:`:** con pool 1/1 el mutante espera 60 s; se salta en `sqlite`.
- **11. Criterio 7 incompleto:** falta «con trx y un resolutor que no llama a `read`, cero `SAVEPOINT`». Mecanismo:
  `trx.knexClient.on('query')`.
- **12. Clave de la cola:** la conexión (`await trx.knexClient.client.acquireConnection()`), no el objeto trx: una trx
  anidada de Lucid es otro objeto sobre la misma conexión.

### BAJO
- **13.** El ejemplo del README no compila (`uuid`): usar `'uuid' in actor ? actor.uuid : actor.getModelId()`.
- **14. Citas:** `#resolveLabel` 125-133; README store/sinks y asimetrías 54-78. El resto, correctas.

## D-14: CORREGIDO. Diseño que queda

1. `resolveActorLabel(actor, ctx: AuditActorLabelContext)`, con
   `read<T>(fn: (client: TransactionClientContract | undefined) => T | Promise<T>): Promise<T>`. Se exporta el tipo en
   `index.ts` y `/types`. Sin trx: `fn(undefined)` y ningún SQL.
2. Savepoint crudo `trx.rawQuery('SAVEPOINT audit_lbl_<n>_<rand>')`, solo si se llama a `read` y hay trx.
3. Cola por conexión. Un `AsyncLocalStorage` marca el `read` activo: un `read` reentrante va a una cola hija y abre su
   savepoint anidado.
4. Detección de consultas ajenas: listener `query` del transactor que mira, por ALS, si la consulta viene del `read`.
5. Cierre:
   - éxito sin consultas ajenas: `RELEASE`;
   - éxito con consultas ajenas: **sin `RELEASE`** (muere en el COMMIT);
   - `fn` lanza o falla el `RELEASE`: `ROLLBACK TO` + `RELEASE`, etiqueta `null`;
   - si además hubo consultas ajenas: `log` **lanza** (pregunta a José);
   - fallo al abrir o en el `ROLLBACK TO`: sale del `log` por canal lateral.
6. El manager espera los `read` pendientes y cierra el ctx.
7. `supportsTransactions` se comprueba tras `enabled` en `log()` y se mantiene en `write()`.

## Respuestas a)–k) (lo que no está ya arriba)

- **b)** Un resolutor 1.0.0 de un argumento compila. Solo rompe a quien invoque `config.resolveActorLabel(x)` a mano
  (se anota en el CHANGELOG).
- **c)** `TransactionClient.rawQuery` va por la conexión de la trx (`lucid/build/src/query_runner/index.js:38-40,124`).
  Sintaxis `SAVEPOINT x` / `RELEASE SAVEPOINT x` / `ROLLBACK TO SAVEPOINT x` válida en los tres (ejecutado). `_lastChild`
  cierto (`knex/lib/execution/transaction.js:69-91`); la 2.ª anidada se cuelga (ejecutado).
- **e)** PG: tras un fallo, `RELEASE` da `25P02`; `ROLLBACK TO` + `RELEASE` sanan (ejecutado). SQLite/MySQL: el RELEASE
  solo falla si el savepoint ya no existe; entonces el `ROLLBACK TO` falla y se propaga. En PG, `RELEASE` de un savepoint
  inexistente aborta la trx (ejecutado).
- **g)** Ningún test existente llama a `log` con `FileLikeStore`. Único efecto observable: el resolutor ya no se invoca.
- **h)** Criterios 1, 3, 4 y 8 comprobables tal cual. El 9 se reescribe: cara 1 «no se destruye», cara 2 «el log
  lanza».
- **i)** `tests/helpers/app.ts` (motor por `TEST_DB`, base con sufijo), `bin/test.ts` (borrado), `package.json`,
  `ci.yml`, `migration_stub.spec.ts`.
- **j)** Añadir `index.ts` y `src/errors.ts` si se crea el error.

## Pregunta del revisor para José (cambia la API pública)

Cuando la etiqueta falla y en esa trx había trabajo concurrente del llamante, el `ROLLBACK TO` lo deshace. ¿Debe `log`
lanzar un error nuevo exportado (p. ej. `E_AUDIT_LABEL_INTERLEAVED`) en vez de seguir con la etiqueta en `null`?
Recomendación: sí, lanzar.

## Aplicado sin firma (propuesto por el revisor)
- `ctx` siempre se pasa (parámetro obligatorio en el tipo).
- D-14 corregido como arriba.
- El harness adapta `migration_stub.spec.ts` sin tocar asserts.
- Instalar desde el registro de npm está permitido.
