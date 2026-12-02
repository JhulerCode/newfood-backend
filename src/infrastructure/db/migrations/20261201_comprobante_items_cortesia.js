/**
 * Migración: agrega la columna comprobante_items.cortesia.
 *
 * Permite distinguir una cortesía (descuento del 100%) de un descuento
 * manual del 100%. Es idempotente.
 *
 * Ejecutar con:
 *   npm run migrate:comprobante-cortesia
 */
import pg from 'pg'
import config from '../../../config.js'

const client = new pg.Client({ connectionString: config.dbUri })
await client.connect()

try {
    await client.query('begin')

    await client.query(`
        alter table comprobante_items
        add column if not exists cortesia boolean not null default false
    `)

    await client.query('commit')
    console.log('OK comprobante_items.cortesia agregada')
} catch (error) {
    await client.query('rollback')
    throw error
} finally {
    await client.end()
}
