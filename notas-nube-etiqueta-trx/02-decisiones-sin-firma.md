# Decisiones del coordinador (E1)

José no contestó en 30 minutos (pregunta enviada 04:23 UTC, plazo 04:54 UTC, 2026-12-05).

## Aplicado sin firma

- **Cuando la etiqueta falla y había trabajo concurrente del llamante en la misma trx, ¿`log` lanza un error nuevo
  exportado en vez de seguir con la etiqueta en `null`?** → **Sí, lanza** (recomendación del revisor). Motivo: sin el
  error, el `ROLLBACK TO` deshace en silencio escrituras del llamante, que es la condición de parada del propio
  encargo. No amplía el alcance: es el cierre de la segunda parte del Objetivo («que, si falla, no rompa la operación
  del llamante» sin que nadie se entere). Es API nueva: un error exportado; se documenta en README y CHANGELOG.
- **D-14 corregido** según `01-revision-del-encargo.md` (sin `RELEASE` cuando hubo consultas ajenas; canal lateral para
  los errores fatales; el manager espera los `read` pendientes y cierra el ctx; reentrada anidada; cola por conexión).
- **Criterios 6, 7, 9, 10 y la ráfaga** reescritos como indica la revisión.
- **`migration_stub.spec.ts`**: la lectura de columnas se hace por motor; ningún assert cambia.
- **«Nada de npm»** se entiende como «no publicar»: instalar `pg` y `mysql2` desde el registro está permitido, porque
  el encargo lo pide.
- **Ficheros que se pueden tocar:** se añaden `index.ts` y `src/errors.ts` (si se crea el error).
