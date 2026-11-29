/**
 * Migración: precisión de kardexes.cantidad y corrección de movimientos de
 * POLLO PARA BRASA.
 *
 * 1. Cambia kardexes.cantidad de numeric(10,2) a numeric(10,6).
 * 2. Elimina los movimientos de POLLO PARA BRASA generados por ventas de
 *    MOSTRAZO BROASTER (receta anterior con 0.1).
 * 3. Recalcula los movimientos de POLLO PARA BRASA de ventas no combo usando
 *    el snapshot de receta guardado en transaccion_items.receta_insumos, para
 *    recuperar valores como 0.125 en lugar de 0.13.
 *
 * Es idempotente: puede ejecutarse más de una vez sin duplicar efectos.
 *
 * Por defecto opera sobre la empresa 9af768e5-b712-4e73-b114-89cec50023fa.
 * Para otra empresa: EMPRESA_ID=<id> node src/infrastructure/db/migrations/20261129_kardex_cantidad_numeric_10_6.js
 */
import pg from 'pg'
import config from '../../../config.js'

const INSUMO = 'POLLO PARA BRASA'
const MOSTRAZO_LIKE = 'MOSTRAZO BROASTER%'

const client = new pg.Client({ connectionString: config.dbUri })
await client.connect()

try {
    await client.query('begin')

    await client.query(`
        alter table kardexes
        alter column cantidad type numeric(10, 6)
    `)

    const empresaId = process.env.EMPRESA_ID || '9af768e5-b712-4e73-b114-89cec50023fa'
    const empresas = await client.query(
        `select id as empresa from empresas where id = $1`,
        [empresaId],
    )
    if (!empresas.rows.length) {
        throw new Error(`No existe la empresa ${empresaId}`)
    }

    let deleted = 0
    let updated = 0

    for (const { empresa } of empresas.rows) {
        const insumo = await client.query(
            `select id from articulos where empresa = $1 and upper(nombre) = upper($2) limit 1`,
            [empresa, INSUMO],
        )
        if (!insumo.rows.length) continue
        const insumoId = insumo.rows[0].id

        // 2. Quitar POLLO PARA BRASA de las ventas de Mostrazo Broaster.
        const del = await client.query(
            `delete from kardexes k
             using transaccion_items ti
             where k.empresa = $1
               and k.articulo = $2
               and k.transaccion_item = ti.id
               and ti.empresa = $1
               and ti.is_combo = false
               and ti.articulo in (
                   select id from articulos
                   where empresa = $1 and upper(nombre) like upper($3)
               )`,
            [empresa, insumoId, MOSTRAZO_LIKE],
        )
        deleted += del.rowCount

        // 3. Recalcular movimientos no combo con el snapshot de la receta.
        const rows = await client.query(
            `select k.id, k.cantidad, ti.cantidad as ti_cantidad, ti.receta_insumos
             from kardexes k
             join transaccion_items ti on ti.id = k.transaccion_item
             where k.empresa = $1
               and k.tipo = 2
               and k.articulo = $2
               and ti.is_combo = false`,
            [empresa, insumoId],
        )

        for (const row of rows.rows) {
            const snapshot =
                typeof row.receta_insumos === 'string'
                    ? JSON.parse(row.receta_insumos)
                    : row.receta_insumos

            if (!Array.isArray(snapshot)) continue

            let recetaCantidad = 0
            for (const r of snapshot) {
                if (
                    r.articulo === insumoId &&
                    (r.articulo_variant === insumoId || !r.articulo_variant)
                ) {
                    recetaCantidad += Number(r.cantidad)
                }
            }

            const exacta = recetaCantidad * Number(row.ti_cantidad)
            if (exacta > 0 && Math.abs(Number(row.cantidad) - exacta) > 1e-9) {
                await client.query(
                    `update kardexes set cantidad = $1, "updatedAt" = now() where id = $2`,
                    [exacta, row.id],
                )
                updated++
            }
        }
    }

    await client.query('commit')
    console.log(
        `OK kardexes.cantidad -> numeric(10,6) | eliminados: ${deleted} | actualizados: ${updated}`,
    )
} catch (error) {
    await client.query('rollback')
    throw error
} finally {
    await client.end()
}
