# 07 — Entrega de la ronda C1: PARADA por un CRÍTICO

Fecha: 2026-12-07. Rama `nube/etiqueta-trx`. Código en `9b8e6d3` (verde y subido). **No publicar.**

## Por qué se para

El reataque encontró un CRÍTICO (N1, `06-ronda-C1.md`). La regla «Si José no contesta», excepción (2),
manda parar en un estado verde y confirmado y dejarlo descrito. No se ha aplicado ninguna corrección
posterior al reataque.

## Qué cambia para quien usa el paquete (tal como está en `9b8e6d3`)

- Un `log` lanzado dentro del `fn` de `ctx.read`, si `fn` falla después, lanza
  `E_AUDIT_LABEL_INTERLEAVED` en vez de perder su fila en silencio (opción (a) de José).
- Dos `read` del mismo resolutor ya no dan falso positivo.
- Una caché de promesas compartida entre eventos ya no se bloquea en el caso original.

## Lo que queda mal

| | Qué | Gravedad |
|---|---|---|
| N1 | La misma pérdida silenciosa de C1, por `activity().log()` y `audit.write()` dentro de `fn` | 🔴 CRÍTICO |
| N2 | Un sink que llama a `audit.log` con la misma trx se cuelga, aunque no se use `ctx.read` (en 1.0.0 no) | 🟡 MEDIO |
| N3 | Variante de la caché compartida que aún se cuelga; README/CHANGELOG lo niegan sin condición | 🟡 MEDIO |
| N4, N5 | Ver `06-ronda-C1.md` | ⚪ BAJO |

## Cifras

Ver la tabla de `06-ronda-C1.md`: 93 + 1 omitido en `:memory:`; 94/94 en sqlite-file, PG y MySQL;
typecheck, build y purity bien. Ejecutadas por el implementador (opus). Partida de E1: 70/70.

## Aplicado sin firma

- «A1: turno solo por `read` y fase de escritura» → aplicado así en la ronda. El reataque muestra que la
  fase de escritura retiene el turno de más (N2).

## Recomendación (no aplicada)

Una segunda ronda corta con el mismo implementador:

1. N1: `write()` bajo marca propia; test (rojo antes) por `activity()` y por `write()`; mutante.
2. N2: turno de escritura solo si la conexión tiene estado de `read`, y soltarlo antes de los sinks; test
   con plazo; mutante.
3. N3, N4, N5: acotar README y CHANGELOG.
4. Puertas completas y otro reataque opus.

## Lo que queda para José

- Decidir si se hace esa segunda ronda (N1 sigue la decisión (a) ya tomada; N2 cambia cuándo se toma el
  turno).
- Publicar y etiquetar 1.1.0 solo después. Nada se ha publicado, etiquetado ni fusionado.
