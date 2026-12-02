/**
 * Elimina las empresas legadas FICUS y RUISEÑORES, conservando:
 *  - Las sucursales FICUS y RUISEÑORES de IRMA'S BRASA.
 *  - El historial (transacciones, comprobantes, kardex).
 *
 * Los artículos legados que tienen historial se reasignan a IRMA'S BRASA
 * como inactivos. Los que no tienen ninguna referencia se eliminan.
 *
 * Uso:
 *   node scripts/delete-empresas-legadas.mjs            -> simulación
 *   node scripts/delete-empresas-legadas.mjs --apply    -> aplica
 */

import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { config as dotenvConfig } from 'dotenv'
import pg from 'pg'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
dotenvConfig({ path: path.resolve(__dirname, '../.env') })

const LEGACY = [
    '8d75968f-8cc4-4e1d-b253-0746524b8f74',
    '9d75968f-8cc4-4e1d-b253-0746524b8f73',
]
const ACTUAL = '4e3a40b8-79bb-47e8-a561-bbc758a55e2c'
const APPLY = process.argv.includes('--apply')

const client = new pg.Client({ connectionString: process.env.DB_URI })

async function q(sql, params = []) {
    const { rows } = await client.query(sql, params)
    return rows
}

async function countByEmpresa(table, ids) {
    const rows = await q(`SELECT COUNT(*)::int AS total FROM "${table}" WHERE empresa = ANY($1)`, [
        ids,
    ])
    return rows[0].total
}

async function clearEmpresaCache(empresas) {
    if (!process.env.REDIS_URI) return

    try {
        const { default: Redis } = await import('ioredis')
        const redis = new Redis(process.env.REDIS_URI, {
            lazyConnect: true,
            maxRetriesPerRequest: 1,
        })

        await redis.connect()

        const prefix = process.env.REDIS_KEY_PREFIX || ''
        const keys = []

        for (const empresa of empresas) {
            keys.push(`${prefix}empresa:${empresa.id}`)
            if (empresa.subdominio) {
                keys.push(`${prefix}empresa_subdominio:${empresa.subdominio}`)
            }
        }

        if (keys.length > 0) await redis.del(...keys)

        await redis.quit()
        console.log('Redis: caché de las empresas legadas eliminada.')
    } catch (error) {
        console.log(`Redis: no se pudo limpiar la caché (${error.message}).`)
    }
}

async function main() {
    if (!process.env.DB_URI) throw new Error('Falta DB_URI en backend/.env')

    await client.connect()
    await client.query('BEGIN')

    try {
        console.log(`\nEmpresa válida : ${ACTUAL}`)
        console.log(`Empresas a eliminar: ${LEGACY.join(', ')}`)
        console.log(`Modo           : ${APPLY ? 'APLICAR' : 'SIMULACIÓN (rollback)'}\n`)

        // --- Validar empresas legadas --- //
        const empresasLegadas = await q(
            `SELECT id, ruc, razon_social, subdominio FROM empresas WHERE id = ANY($1)`,
            [LEGACY],
        )

        if (empresasLegadas.length !== LEGACY.length) {
            throw new Error(
                `Se esperaban ${LEGACY.length} empresas legadas y se encontraron ${empresasLegadas.length}`,
            )
        }

        const rucsEsperados = new Set(['FICUS', 'RUISEÑORES'])
        for (const empresa of empresasLegadas) {
            if (!rucsEsperados.has(empresa.ruc)) {
                throw new Error(
                    `La empresa ${empresa.id} no parece ser legada (RUC: ${empresa.ruc})`,
                )
            }
        }

        // --- Validar que las sucursales con esos IDs se conservan --- //
        const sucursales = await q(
            `SELECT id, codigo, activo, empresa FROM sucursales WHERE id = ANY($1) ORDER BY codigo`,
            [LEGACY],
        )

        if (sucursales.length !== 2) {
            throw new Error(
                `Se esperaban 2 sucursales con esos IDs y se encontraron ${sucursales.length}`,
            )
        }
        if (sucursales.some((sucursal) => sucursal.empresa !== ACTUAL)) {
            throw new Error('Las sucursales con esos IDs no pertenecen a la empresa válida')
        }

        // --- Conteos de sucursales antes (para comprobar que no se tocan) --- //
        const tablasSucursal = [
            'sucursal_articulos',
            'sucursal_articulo_variants',
            'produccion_areas',
            'salones',
            'sucursal_pago_metodos',
            'sucursal_comprobante_tipos',
        ]
        const antesSucursal = {}
        for (const tabla of tablasSucursal) {
            const rows = await q(
                `SELECT COUNT(*)::int AS total FROM "${tabla}" WHERE sucursal = ANY($1)`,
                [LEGACY],
            )
            antesSucursal[tabla] = rows[0].total
        }

        // --- Artículos legados --- //
        const articulosLegados = await q(
            `SELECT id FROM articulos WHERE empresa = ANY($1)`,
            [LEGACY],
        )
        const articulosLegadosSet = new Set(articulosLegados.map((row) => row.id))

        if (articulosLegadosSet.size === 0) {
            throw new Error('No se encontraron artículos legados')
        }

        // Artículos referenciados por historial (por artículo o por variante).
        const referenciadosRows = await q(
            `
            WITH legacy_articles AS (
                SELECT id FROM articulos WHERE empresa = ANY($1)
            ),
            legacy_variants AS (
                SELECT id, articulo FROM articulo_variants WHERE empresa = ANY($1)
            )
            SELECT articulo AS id FROM transaccion_items WHERE articulo IN (SELECT id FROM legacy_articles)
            UNION
            SELECT articulo FROM comprobante_items WHERE articulo IN (SELECT id FROM legacy_articles)
            UNION
            SELECT articulo FROM kardexes WHERE articulo IN (SELECT id FROM legacy_articles)
            UNION
            SELECT v.articulo FROM transaccion_items x JOIN legacy_variants v ON v.id = x.articulo_variant
            UNION
            SELECT v.articulo FROM comprobante_items x JOIN legacy_variants v ON v.id = x.articulo_variant
            UNION
            SELECT v.articulo FROM kardexes x JOIN legacy_variants v ON v.id = x.articulo_variant
            `,
            [LEGACY],
        )

        const referenciados = [...new Set(referenciadosRows.map((row) => row.id))]
        const referenciadosSet = new Set(referenciados)
        const noReferenciados = [...articulosLegadosSet].filter(
            (id) => !referenciadosSet.has(id),
        )

        if (referenciados.length + noReferenciados.length !== articulosLegadosSet.size) {
            throw new Error('No cuadran los artículos referenciados y no referenciados')
        }

        // --- Comprobar que no queden otras referencias por empresa --- //
        const tablasEmpresa = await q(
            `SELECT table_name FROM information_schema.columns
             WHERE table_schema = 'public' AND column_name = 'empresa'
             ORDER BY table_name`,
        )

        const bloqueos = []
        for (const { table_name } of tablasEmpresa) {
            const total = await countByEmpresa(table_name, LEGACY)
            if (total > 0) bloqueos.push(`${table_name}: ${total}`)
        }

        // Solo deben quedar artículos y variantes, que se procesan abajo.
        const bloqueosReales = bloqueos.filter(
            (item) =>
                !item.startsWith('articulos:') && !item.startsWith('articulo_variants:'),
        )

        if (bloqueosReales.length > 0) {
            throw new Error(
                `Hay otras referencias a las empresas legadas: ${bloqueosReales.join(', ')}`,
            )
        }

        console.log('Artículos legados encontrados:', articulosLegadosSet.size)
        console.log('  Con historial (se reasignan inactivos):', referenciados.length)
        console.log('  Sin referencias (se eliminan):', noReferenciados.length)
        console.log('')

        // --- Reasignar artículos con historial a la empresa válida --- //
        let reasignados = 0
        let variantesReasignadas = 0

        if (referenciados.length > 0) {
            const resArticulos = await client.query(
                `UPDATE articulos
                 SET empresa = $2, activo = false, "updatedAt" = NOW()
                 WHERE id = ANY($1) AND empresa = ANY($3)`,
                [referenciados, ACTUAL, LEGACY],
            )
            reasignados = resArticulos.rowCount

            const resVariantes = await client.query(
                `UPDATE articulo_variants
                 SET empresa = $2, activo = false, "updatedAt" = NOW()
                 WHERE articulo = ANY($1) AND empresa = ANY($3)`,
                [referenciados, ACTUAL, LEGACY],
            )
            variantesReasignadas = resVariantes.rowCount
        }

        // --- Eliminar artículos sin historial --- //
        let variantesEliminadas = 0
        let articulosEliminados = 0

        if (noReferenciados.length > 0) {
            const resVariantes = await client.query(
                `DELETE FROM articulo_variants
                 WHERE articulo = ANY($1) AND empresa = ANY($2)`,
                [noReferenciados, LEGACY],
            )
            variantesEliminadas = resVariantes.rowCount

            const resArticulos = await client.query(
                `DELETE FROM articulos WHERE id = ANY($1) AND empresa = ANY($2)`,
                [noReferenciados, LEGACY],
            )
            articulosEliminados = resArticulos.rowCount
        }

        // --- Verificar que ya no queden artículos/variantes legados --- //
        const restantesArticulos = await countByEmpresa('articulos', LEGACY)
        const restantesVariantes = await countByEmpresa('articulo_variants', LEGACY)
        if (restantesArticulos !== 0 || restantesVariantes !== 0) {
            throw new Error(
                `Quedaron referencias legadas: artículos=${restantesArticulos}, variantes=${restantesVariantes}`,
            )
        }

        // --- Eliminar las empresas legadas --- //
        const resEmpresas = await client.query(`DELETE FROM empresas WHERE id = ANY($1)`, [LEGACY])

        if (resEmpresas.rowCount !== LEGACY.length) {
            throw new Error(
                `Se esperaban ${LEGACY.length} empresas eliminadas y se eliminaron ${resEmpresas.rowCount}`,
            )
        }

        // --- Validaciones finales --- //
        const empresasRestantes = await q(
            `SELECT COUNT(*)::int AS total FROM empresas WHERE id = ANY($1)`,
            [LEGACY],
        )
        const sucursalesRestantes = await q(
            `SELECT COUNT(*)::int AS total FROM sucursales WHERE id = ANY($1) AND empresa = $2`,
            [LEGACY, ACTUAL],
        )
        const articulosActual = await q(
            `SELECT COUNT(*)::int AS total FROM articulos WHERE empresa = $1`,
            [ACTUAL],
        )
        const variantesActual = await q(
            `SELECT COUNT(*)::int AS total FROM articulo_variants WHERE empresa = $1`,
            [ACTUAL],
        )

        const despuesSucursal = {}
        for (const tabla of tablasSucursal) {
            const rows = await q(
                `SELECT COUNT(*)::int AS total FROM "${tabla}" WHERE sucursal = ANY($1)`,
                [LEGACY],
            )
            despuesSucursal[tabla] = rows[0].total
        }

        const sucursalesIntactas = tablasSucursal.every(
            (tabla) => antesSucursal[tabla] === despuesSucursal[tabla],
        )

        if (empresasRestantes[0].total !== 0) throw new Error('Quedaron empresas legadas')
        if (sucursalesRestantes[0].total !== 2) throw new Error('Se perdieron sucursales')
        if (!sucursalesIntactas) throw new Error('Cambiaron datos de las sucursales')

        // Verificar que el historial no quedó huérfano.
        const huerfanos = await q(`
            SELECT
                (SELECT COUNT(*)::int FROM transaccion_items x
                 LEFT JOIN articulos a ON a.id = x.articulo
                 WHERE x.articulo IS NOT NULL AND a.id IS NULL) AS transaccion_articulo,
                (SELECT COUNT(*)::int FROM transaccion_items x
                 LEFT JOIN articulo_variants v ON v.id = x.articulo_variant
                 WHERE x.articulo_variant IS NOT NULL AND v.id IS NULL) AS transaccion_variante,
                (SELECT COUNT(*)::int FROM comprobante_items x
                 LEFT JOIN articulos a ON a.id = x.articulo
                 WHERE x.articulo IS NOT NULL AND a.id IS NULL) AS comprobante_articulo,
                (SELECT COUNT(*)::int FROM comprobante_items x
                 LEFT JOIN articulo_variants v ON v.id = x.articulo_variant
                 WHERE x.articulo_variant IS NOT NULL AND v.id IS NULL) AS comprobante_variante,
                (SELECT COUNT(*)::int FROM kardexes x
                 LEFT JOIN articulos a ON a.id = x.articulo
                 WHERE x.articulo IS NOT NULL AND a.id IS NULL) AS kardex_articulo,
                (SELECT COUNT(*)::int FROM kardexes x
                 LEFT JOIN articulo_variants v ON v.id = x.articulo_variant
                 WHERE x.articulo_variant IS NOT NULL AND v.id IS NULL) AS kardex_variante
        `)

        if (Object.values(huerfanos[0]).some((total) => total > 0)) {
            throw new Error(`El historial quedó con referencias huérfanas: ${JSON.stringify(huerfanos[0])}`)
        }

        console.log('Resumen:')
        console.table({
            'Empresas legadas eliminadas': resEmpresas.rowCount,
            'Artículos reasignados (inactivos)': reasignados,
            'Variantes reasignadas (inactivas)': variantesReasignadas,
            'Artículos eliminados sin historial': articulosEliminados,
            'Variantes eliminadas sin historial': variantesEliminadas,
            'Artículos actuales de IRMA\'S BRASA': articulosActual[0].total,
            'Variantes actuales de IRMA\'S BRASA': variantesActual[0].total,
            'Sucursales conservadas': sucursalesRestantes[0].total,
        })

        console.log('\nSucursales que se conservan:')
        console.table(sucursales)

        console.log('\nConteos de sucursal antes/después:')
        console.table(
            tablasSucursal.map((tabla) => ({
                tabla,
                antes: antesSucursal[tabla],
                despues: despuesSucursal[tabla],
            })),
        )

        if (APPLY) {
            await client.query('COMMIT')
            await clearEmpresaCache(empresasLegadas)
            console.log('\n✅ Empresas legadas eliminadas y cambios confirmados.')
        } else {
            await client.query('ROLLBACK')
            console.log('\n🧪 Simulación completada. No se guardó ningún cambio.')
            console.log('Para aplicar, ejecuta el mismo comando con --apply.')
        }
    } catch (error) {
        await client.query('ROLLBACK')
        throw error
    } finally {
        await client.end()
    }
}

main().catch((error) => {
    console.error('\n❌ Error:', error.message)
    process.exitCode = 1
})
