import { BaseModel, column } from '@adonisjs/lucid/orm'
import { compose } from '@adonisjs/core/helpers'
import { DateTime } from 'luxon'
import { auditable } from '../../src/auditable.js'
import { hasUuid } from '../../src/traits/has_uuid.js'

/**
 * El modelo del caso peligroso: tiene campos sensibles y **no** define
 * `toLog()`. Es exactamente lo que hará quien lea "ponle `auditable()` al
 * modelo y ya" — y por tanto el único caso que de verdad prueba el default.
 *
 * `password` está oculto con `serializeAs: null`; `refreshToken` no, y depende
 * únicamente de la redacción por nombre. Las dos redes, cada una en un campo.
 */
export class TestAccount extends compose(BaseModel, hasUuid, auditable({ eventPrefix: 'account' })) {
  static table = 'test_accounts'
  static primaryKey = 'uuid'

  @column({ isPrimary: true })
  declare uuid: string

  @column()
  declare email: string

  @column({ columnName: 'display_name' })
  declare displayName: string | null

  @column({ serializeAs: null })
  declare password: string

  /**
   * Nombre inocente, contenido sensible. Ninguna lista de palabras lo va a
   * atrapar: si no llega al rastro es EXCLUSIVAMENTE porque
   * `auditable ⊆ serializable` funciona.
   */
  @column({ serializeAs: null, columnName: 'internal_notes' })
  declare internalNotes: string | null

  @column({ columnName: 'refresh_token' })
  declare refreshToken: string | null

  @column({ columnName: 'is_active' })
  declare isActive: boolean

  @column({
    prepare: (v: any) => (v == null ? v : JSON.stringify(v)),
    consume: (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v),
  })
  declare settings: Record<string, any> | null

  @column.dateTime({ autoCreate: true, columnName: 'created_at' })
  declare createdAt: DateTime

  @column.dateTime({ autoCreate: true, autoUpdate: true, columnName: 'updated_at' })
  declare updatedAt: DateTime

  getModelId(): string {
    return this.uuid
  }
}

// El morph lo fija normalmente `@MorphMap`; el paquete solo LEE la propiedad,
// así que los tests la ponen a mano y no arrastran esa dependencia.
;(TestAccount.prototype as any).__morphMapName = 'test_accounts'

/**
 * El modelo con `toLog()` explícito: sirve para comprobar que un snapshot a
 * medida sigue pasando por la redacción, y que puede auditar campos calculados
 * que no son columnas.
 */
export class TestDocument extends compose(BaseModel, hasUuid, auditable({ eventPrefix: 'doc' })) {
  static table = 'test_documents'
  static primaryKey = 'uuid'

  @column({ isPrimary: true })
  declare uuid: string

  @column()
  declare title: string

  @column()
  declare body: string | null

  @column.dateTime({ autoCreate: true, columnName: 'created_at' })
  declare createdAt: DateTime

  @column.dateTime({ autoCreate: true, autoUpdate: true, columnName: 'updated_at' })
  declare updatedAt: DateTime

  getModelId(): string {
    return this.uuid
  }

  toLog(): Record<string, any> {
    return {
      uuid: this.uuid,
      title: this.title,
      // Campo calculado: no es columna, y aun así debe llegar al rastro.
      length: this.body?.length ?? 0,
      // Sensible por nombre: el `toLog()` lo incluye a propósito, y la
      // redacción debe eliminarlo igual. Es el fallo realista — alguien añade
      // un campo al snapshot sin pensar que es un secreto.
      api_key: 'sk-no-debe-aparecer',
    }
  }
}
;(TestDocument.prototype as any).__morphMapName = 'test_documents'
