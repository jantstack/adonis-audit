/**
 * La segunda red, aislada.
 *
 * Sobre-redactar también es un fallo: pierdes el rastro sin que nadie se
 * entere. Por eso la mitad de estos casos comprueba lo que NO debe redactarse.
 */

import { test } from '@japa/runner'
import { isRedactedFieldName, normalizeFieldName, redact } from '../src/redaction.js'

test.group('redacción · nombres', () => {
  test('camelCase y snake_case colisionan a propósito', ({ assert }) => {
    assert.equal(normalizeFieldName('refreshToken'), 'refresh_token')
    assert.equal(normalizeFieldName('refresh_token'), 'refresh_token')
    assert.equal(normalizeFieldName('APIKey'), 'api_key')
  })

  test('atrapa los secretos por nombre exacto, prefijo y sufijo', ({ assert }) => {
    for (const name of [
      'password',
      'passwordHash',
      'password_confirmation',
      'secret',
      'clientSecret',
      'api_key',
      'apiKey',
      'refreshToken',
      'access_token',
      'privateKey',
      'stripe_secret',
      'user_credentials',
      'session_id',
      'cvv',
      // Siglas: sin separarlas quedaría 'apitoken', que no casa con nada.
      'APIToken',
      'APIKey',
      'OAuthSecret',
    ]) {
      assert.isTrue(isRedactedFieldName(name), `${name} debería redactarse`)
    }
  })

  test('NO atrapa nombres inocentes que se le parecen', ({ assert }) => {
    // Sobre-redactar deja huecos silenciosos en el historial. Estos son los
    // falsos positivos que una lista descuidada produce.
    for (const name of [
      'tokenizer',
      'passwordless_enabled',
      'secretary_name',
      'keyboard_layout',
      'monkey',
      'name',
      'email',
      'title',
      'is_active',
      'organizationUuid',
      'hash_algorithm',
    ]) {
      assert.isFalse(isRedactedFieldName(name), `${name} NO debería redactarse`)
    }
  })

  test('acepta reglas extra en string y en expresión regular', ({ assert }) => {
    assert.isTrue(isRedactedFieldName('salaryBand', ['salary_band']))
    assert.isTrue(isRedactedFieldName('interno_score', [/^interno_/]))
    assert.isFalse(isRedactedFieldName('publico', ['salary_band']))
  })
})

test.group('redacción · objetos', () => {
  test('elimina en vez de enmascarar', ({ assert }) => {
    const out = redact({ email: 'a@b.c', password: 'x' })
    assert.notProperty(out, 'password')
    // Un marcador '[REDACTED]' confirmaría que el campo existe y cambió, que ya
    // es más de lo que un log debe filtrar sobre un secreto.
    assert.notInclude(JSON.stringify(out), 'REDACTED')
    assert.propertyVal(out, 'email', 'a@b.c')
  })

  test('devuelve el MISMO objeto si no había nada que quitar', ({ assert }) => {
    const input = { email: 'a@b.c' }
    assert.strictEqual(redact(input), input)
  })

  test('deja pasar null y undefined sin romperse', ({ assert }) => {
    assert.isNull(redact(null))
    assert.isUndefined(redact(undefined))
  })

  /**
   * El agujero que hace falsa la promesa del paquete si no se cierra.
   *
   * Una columna `settings` de tipo json es legítimamente serializable —el campo
   * en sí no es secreto, así que nadie le pone `serializeAs: null`— y su nombre
   * no está en ninguna lista. Las DOS redes fallan a la vez, y el secreto acaba
   * en claro en la tabla que, según el propio diseño, tiene más lectores y más
   * retención que la original.
   */
  test('alcanza los secretos anidados en columnas JSON', ({ assert }) => {
    const out = redact({
      email: 'a@b.c',
      settings: { api_key: 'sk-live-SECRETO', theme: 'dark' },
      integrations: [
        { name: 'stripe', secret_key: 'whsec_SECRETO' },
        { name: 'plano', url: 'https://x' },
      ],
      deep: { a: { b: { c: { password: 'SECRETO' } } } },
    })

    assert.notInclude(JSON.stringify(out), 'SECRETO')
    // Y lo no sensible del mismo objeto sobrevive: se recorta lo justo.
    assert.propertyVal(out.settings, 'theme', 'dark')
    assert.propertyVal(out.integrations[0], 'name', 'stripe')
    assert.lengthOf(out.integrations, 2)
    assert.propertyVal(out, 'email', 'a@b.c')
  })

  test('no se atraganta con estructuras cíclicas', ({ assert }) => {
    const cycle: any = { name: 'raíz', password: 'x' }
    cycle.self = cycle
    assert.doesNotThrow(() => redact(cycle))
    const out = redact(cycle)
    assert.notProperty(out, 'password')
  })

  test('respeta valores no planos sin destruirlos', ({ assert }) => {
    const date = new Date('2026-01-01')
    const out = redact({ when: date, nested: { when: date } })
    assert.strictEqual(out.when, date)
    assert.strictEqual((out.nested as any).when, date)
  })

  test('conserva valores falsy que sí importan', ({ assert }) => {
    const out = redact({ isActive: false, count: 0, note: '' })
    assert.propertyVal(out, 'isActive', false)
    assert.propertyVal(out, 'count', 0)
    assert.propertyVal(out, 'note', '')
  })
})
