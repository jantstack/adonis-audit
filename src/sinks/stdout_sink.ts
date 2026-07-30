import type { AuditEntry, AuditSink } from '../types.js'

/**
 * Emite cada entrada como una línea JSON por stdout.
 *
 * Cero dependencias, y en un contenedor es todo lo que hace falta para que el
 * colector del cluster recoja el rastro. Sirve además de ejemplo mínimo de la
 * interfaz: un sink es una función que recibe la entrada y no promete nada.
 *
 * Ojo con el papel que se le da: un pipeline de logs muestrea, rota y caduca —
 * está diseñado para eso. Esto es una COPIA para alertar y correlacionar. La
 * fuente de verdad, la que responde "quién borró este registro hace dos años",
 * es siempre el store.
 */
export class StdoutAuditSink implements AuditSink {
  readonly name = 'stdout'

  constructor(private readonly stream: NodeJS.WritableStream = process.stdout) {}

  emit(entry: AuditEntry): void {
    this.stream.write(`${JSON.stringify({ type: 'audit', ...entry })}\n`)
  }
}
