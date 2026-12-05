/**
 * Migración: crea articulo_precios_canal y traslada las promociones
 * semanales existentes (articulos.precios_semana / articulo_variants.precios_semana)
 * a la nueva tabla, replicándolas a todos los canales y sucursales.
 *
 * Es idempotente: si se vuelve a ejecutar actualiza únicamente las filas que
 * fueron creadas por la propia migración ("createdBy" is null), sin sobrescribir
 * precios configurados manualmente desde la nueva UI.
 *
 * Ejecutar con:
 *   npm run migrate:precios-canal
 */
import pg from 'pg'
import { randomUUID } from 'node:crypto'
import config from '../../../config.js'
import { VENTA_CANALES_DEFAULT } from '../../../core/articulos/sPreciosCanalCore.js'

const client = new pg.Client({ connectionString: config.dbUri })
await client.connect()

try {
    await client.query('begin')

    await client.query(`
        create table if not exists articulo_precios_canal (
            id varchar(255) primary key,
            empresa varchar(255) not null,
            sucursal varchar(255) not null,
            articulo varchar(255) not null,
            articulo_variant varchar(255) not null,
            canal varchar(255) not null,
            dia integer,
            precio double precision not null,
            "createdBy" varchar(255),
            "updatedBy" varchar(255),
            "createdAt" timestamp with time zone not null default now(),
            "updatedAt" timestamp with time zone not null default now()
        )
    `)

    await client.query(`
        create unique index if not exists articulo_precios_canal_estandar_unique
        on articulo_precios_canal (empresa, sucursal, articulo_variant, canal)
        where dia is null
    `)

    await client.query(`
        create unique index if not exists articulo_precios_canal_dia_unique
        on articulo_precios_canal (empresa, sucursal, articulo_variant, canal, dia)
        where dia is not null
    `)

    await client.query(`
        create index if not exists articulo_precios_canal_lookup
        on articulo_precios_canal (empresa, sucursal, articulo_variant)
    `)

    const sucursalesResult = await client.query(`
        select id, empresa
        from sucursales
        order by empresa, id
    `)

    const sucursalesPorEmpresa = new Map()
    for (const sucursal of sucursalesResult.rows) {
        if (!sucursalesPorEmpresa.has(sucursal.empresa)) {
            sucursalesPorEmpresa.set(sucursal.empresa, [])
        }
        sucursalesPorEmpresa.get(sucursal.empresa).push(sucursal.id)
    }

    const variantesResult = await client.query(`
        select
            v.id as articulo_variant,
            v.articulo,
            v.empresa,
            coalesce(v.precios_semana, a.precios_semana) as precios_semana
        from articulo_variants v
        inner join articulos a on a.id = v.articulo
        where coalesce(v.precios_semana, a.precios_semana) is not null
    `)

    const rows = []
    for (const variante of variantesResult.rows) {
        const sucursales = sucursalesPorEmpresa.get(variante.empresa) || []
        if (sucursales.length == 0) continue

        let precios = variante.precios_semana
        if (typeof precios === 'string') {
            try {
                precios = JSON.parse(precios)
            } catch {
                precios = null
            }
        }
        if (!Array.isArray(precios)) continue

        const dias = precios
            .map((item) => ({
                dia: Number(item?.id),
                pu: item?.pu === null || item?.pu === undefined || item?.pu === ''
                    ? null
                    : Number(item.pu),
            }))
            .filter(
                (item) =>
                    Number.isInteger(item.dia) &&
                    item.dia >= 0 &&
                    item.dia <= 6 &&
                    Number.isFinite(item.pu) &&
                    item.pu >= 0,
            )

        if (dias.length == 0) continue

        for (const sucursal of sucursales) {
            for (const canal of VENTA_CANALES_DEFAULT) {
                for (const item of dias) {
                    const id = randomUUID()
                    rows.push([
                        id,
                        variante.empresa,
                        sucursal,
                        variante.articulo,
                        variante.articulo_variant,
                        CanalId(canal.id),
                        item.dia,
                        item.pu,
                        null,
                        null,
                    ])
                }
            }
        }
    }

    const BATCH_SIZE = 500
    let insertados = 0

    for (let i = 0; i < rows.length; i += BATCH_SIZE) {
        const batch = rows.slice(i, i + BATCH_SIZE)
        const values = []
        const params = []

        for (const row of batch) {
            const offset = params.length
            values.push(
                `($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, $${offset + 5}, $${offset + 6}, $${offset + 7}, $${offset + 8}, $${offset + 9}, $${offset + 10})`,
            )
            params.push(
                row[0],
                row[1],
                row[2],
                row[3],
                row[4],
                row[5],
                row[6],
                row[7],
                row[8],
                row[9],
            )
        }

        const result = await client.query(
            `
                insert into articulo_precios_canal
                    (id, empresa, sucursal, articulo, articulo_variant, canal, dia, precio, "createdBy", "updatedBy")
                values ${values.join(', ')}
                on conflict (empresa, sucursal, articulo_variant, canal, dia)
                    where dia is not null
                do update set
                    precio = excluded.precio,
                    "updatedAt" = now()
                where articulo_precios_canal."createdBy" is null
            `,
            params,
        )

        insertados += result.rowCount
    }

    await client.query('commit')
    console.log(`OK articulo_precios_canal creada. Filas migradas/actualizadas: ${insertados}`)
} catch (error) {
    await client.query('rollback')
    throw error
} finally {
    await client.end()
}

function CanalId(value) {
    return String(value)
}
