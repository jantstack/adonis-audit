# Auditoría adversarial de E1 (`96d1701..ceb1011`)

- **Papel:** auditor de solo lectura; juzga D-14. **Modelo:** opus.
- **Recuento:** CRÍTICO 1 · ALTO 1 · MEDIO 2 · BAJO 5.
- **Veredicto:** no se publica tal cual. La parte de savepoints frente al trabajo del llamante aguanta; fallan la
  reentrada de un `log` dentro de `fn` y el ámbito del turno de la conexión.

## CRÍTICO

### C1 · Un `log` lanzado dentro de `fn` pierde su fila de auditoría si `fn` falla después
- **Dónde:** `src/audit_manager.ts:245-250` (cola hija), `:124-127` (listener), `:325-338`.
- **Secuencia:** dentro de
  `ctx.read(async c => { await otro.log(X, null, {trx: c, actor}); await consultaQueFalla(c) })`:
  1. el INSERT de X se emite con el ALS del frame exterior, así que no cuenta como SQL ajeno;
  2. `fn` lanza, `ROLLBACK TO` borra la fila de X;
  3. el `log` de X ya había resuelto bien y el `log` exterior termina bien, con la etiqueta en `null`;
  4. el COMMIT confirma sin la fila de X.
- **Comprobado ejecutando** en sqlite-file, PG y MySQL (`innerLogResolved:true, outerLog:ok, innerRow:false`).
- **Agravante:** README (`:189`) y CHANGELOG anuncian este uso como soportado («does not deadlock»). El test 6b solo
  cubre el caso en que `fn` va bien.
- **Arreglo mínimo:** tratar como ajeno el SQL que salga de otra `ActorLabelContext` aunque descienda del frame (el
  fallo lanzaría), o rechazar un `log` con trx dentro de `fn`.

## ALTO

### A1 · Cuelgue sin plazo con una caché de etiquetas compartida entre eventos
- **Dónde:** `src/audit_manager.ts:257-262`. Causa: el evento retiene el turno de la conexión hasta escribir su fila,
  también mientras corre el resolutor (diferencia provisional 3 del implementador).
- **Secuencia:** dos `log` en `Promise.all` sobre la misma trx; el resolutor memoiza en un `Map` las promesas de
  `ctx.read` por clave. A toma el turno; B registra en la caché `ctxB.read(org)`, en cola detrás de A; A pide la org,
  acierta en la caché y espera la lectura de B; A nunca termina y B nunca recibe el turno.
- **Comprobado ejecutando:** cuelgue en sqlite-file y PG; sin trx termina.
- **Efecto añadido:** un resolutor lento tras su `read` bloquea todos los eventos de esa conexión.
- **Arreglo mínimo:** tomar el turno en cada `read`, soltarlo al cerrarlo y volver a tomarlo solo en la fase de
  escritura, donde no se espera código del usuario.

## MEDIO
- **M1.** Las escrituras dentro de `fn` se deshacen en silencio si `fn` falla (comprobado en los tres motores). No está
  documentado. El mixin `auditable()` usado con el `client` dentro de `fn` cae aquí y en C1.
- **M2.** Falso positivo de `E_AUDIT_LABEL_INTERLEAVED` (`src/audit_manager.ts:126-127`): un `read` interior que falla
  mientras el `read` exterior del mismo resolutor hace una consulta concurrente lanza aunque todo el SQL era del
  resolutor (comprobado en los tres motores). Va contra «que, si falla, no rompa la operación del llamante».

## BAJO
- **B1.** README `:184-185` y CHANGELOG: «even one your resolver catches → label is `null`» no ocurre en SQLite ni
  MySQL.
- **B2.** `log()` ahora se salta también `resolveActor()` y `builder.by()` cuando el store no es transaccional
  (`:401-403`): cambia qué error sale primero; el CHANGELOG solo habla del resolutor.
- **B3.** El SQL del savepoint va por `trxClient.query` (API interna de knex): no aparece en `db:query` ni en el debug de
  Lucid; sí en el evento `query` de knex.
- **B4.** Harness: si `app.boot()` falla tras `CREATE DATABASE`, la base queda huérfana (`tests/helpers/app.ts:150-160`);
  tampoco se borra en un cuelgue (declarado).
- **B5.** `ctx` obligatorio en el tipo rompe a quien llame a `config.resolveActorLabel(x)` a mano (declarado).

## D-14: CORREGIDO (otra vez)
El núcleo vale: savepoint crudo, detección de SQL ajeno, sin `RELEASE` con SQL ajeno, lanzar con SQL ajeno y fallo. Hay
que corregir la reentrada de un `log` dentro de `fn` (C1) y el ámbito del turno (A1).

Juicio de las 7 diferencias provisionales del implementador:
1. `trxClient.query` en vez de `trx.rawQuery`: **confirmada** (emisión síncrona comprobada en knex 3.3.0; API interna).
2. Listener en el cliente de la trx raíz: **confirmada**.
3. Retener el turno hasta escribir la fila: **corregir** (causa A1).
4. ALS de la resolución: **confirmada**, con la limitación de que se pierde si el `log` sale por otro contexto asíncrono.
5. Sondeo `SELECT 1`: **confirmada**.
6. `rolledBack` ⇒ etiqueta `null`: **aceptable**; documentar con precisión (B1).
7. `read` tras cerrar rechaza con un `Error` plano: **confirmada**.

## Lo que se intentó y no se rompió
- Hermana plana intercalada con fallo: el `log` lanza. Evento sin etiqueta intercalado con un `read` que falla: lanza.
- 200 savepoints sin liberar en una trx: el COMMIT confirma.
- `fn` que se traga el error en PG: `RELEASE` falla con 25P02, `ROLLBACK TO`, la trx queda sana.
- Listeners sin fugas; sin rechazos sin manejar; resolutor que no espera a `read` o lanza síncrono: cubierto.
- Quien no usa `ctx.read`: cero SQL; la fila, `ActivityBuilder` y los sinks no cambian.
- `package-lock.json`: solo añadidos y la versión; la `description` reescrita es JSON equivalente.
- Ningún assert existente borrado. `actor_label` en PG: 20/20 (ejecutado por el auditor).

## Lo que no se pudo revisar
El job `engines` de CI en GitHub; los mutantes del implementador (no repetidos); cursores de PG intercalados; las suites
completas en los cuatro modos.

## ¿Esto resuelve lo que José pretendía?
**En lo principal, sí; todavía no se puede dar por hecho.** La búsqueda usa la transacción abierta y un fallo no rompe
ni deshace en silencio el trabajo del llamante. Pero un `log` dentro de `fn`, que la documentación anuncia como
soportado, pierde en silencio su fila de auditoría (C1), y una caché de etiquetas compartida entre eventos de la misma
trx se cuelga sin plazo (A1).
