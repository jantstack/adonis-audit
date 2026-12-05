# E1: PARADA por hallazgo CRÍTICO (excepción 2 del encargo)

El auditor encontró un CRÍTICO (C1, `04-auditoria.md`). El encargo manda: «si el auditor encuentra algo CRÍTICO, para
en un estado verde y commiteado y déjalo descrito». **No se lanzó ronda de correcciones ni reataque.**

## Estado en que queda
- Rama `nube/etiqueta-trx`, código en `ceb1011` (tres commits sobre `main` `96d1701`), subida. Sin tag, sin publicar.
- Verde según el implementador (opus), ejecutado por él:

| Puerta | Partida | Final |
|---|---|---|
| typecheck | limpio | limpio |
| `npm test` (sqlite) | 70/70 | 89 pasan, 1 omitido (90) |
| `test:sqlite-file` | no existía | 90/90 |
| `test:pg` | no existía | 90/90 |
| `test:mysql` | no existía | 90/90 |
| build, `check:purity` | — | bien |

- El coordinador comprobó el diff de `tests/migration_stub.spec.ts` (ningún assert cambia) y el de `package.json`; no
  relanzó las suites.
- **No publicable tal cual:** C1 y A1 están abiertos, y el README y el CHANGELOG anuncian como soportado el uso que
  falla en C1.

## Lo que decide José
1. **C1 (crítico):** un `log` dentro de `fn` pierde su fila si `fn` falla después. Dos salidas: (a) que ese fallo lance
   `E_AUDIT_LABEL_INTERLEAVED` (se trata como SQL ajeno); (b) prohibir un `log` con trx dentro de `fn`. Recomendación
   del coordinador: (a), que no quita nada a quien lo usa bien.
2. **A1 (alto):** el turno de la conexión debe cubrir solo cada `read` y la fase de escritura, no el resolutor entero.
3. **M2:** el falso positivo del error nuevo; se arregla junto con C1 (misma detección).
4. **M1, B1, B2, B3:** documentación.
5. Después: ronda de correcciones con el mismo implementador y reataque opus (toca `src/`).

## Modelos
Revisor: opus. Implementador: opus. Auditor: opus. Coordinador: sesión principal.
