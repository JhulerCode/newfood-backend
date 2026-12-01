/**
 * Auditoría de consistencia del catálogo (solo lectura).
 *
 * Sirve para verificar, después de una migración o importación, que los
 * artículos, variantes y relaciones con sucursales quedaron coherentes.
 *
 * Uso:
 *   node src/infrastructure/db/migrations/audit_catalog_consistency.js
 *   EMPRESA_ID=<id> node src/infrastructure/db/migrations/audit_catalog_consistency.js
 */
import pg from 'pg'
import config from '../../../config.js'

const client = new pg.Client({ connectionString: config.dbUri })
await client.connect()

const empresaId = process.env.EMPRESA_ID || null
const params = [empresaId]

async function report(label, sql) {
    const { rows } = await client.query(sql, params)
    console.log(`\n=== ${label} (${rows.length}) ===`)
    for (const row of rows.slice(0, 25)) console.log(JSON.stringify(row))
    if (rows.length > 25) console.log(`... y ${rows.length - 25} más`)
}

try {
    console.log(`Empresa: ${empresaId || 'TODAS'}`)

    await report(
        'Artículos ACTIVOS con variante por defecto INACTIVA',
        `select a.empresa, e.nombre_comercial, a.id, a.nombre
         from articulos a
         join articulo_variants v on v.articulo = a.id and v.id = a.id
         join empresas e on e.id = a.empresa
         where a.has_variants = false
           and a.activo = true
           and v.activo = false
           and ($1::varchar is null or a.empresa = $1::varchar)
         order by e.nombre_comercial, a.nombre`,
    )

    await report(
        'Artículos ACTIVOS con variantes pero SIN ninguna variante activa',
        `select a.empresa, e.nombre_comercial, a.id, a.nombre
         from articulos a
         join empresas e on e.id = a.empresa
         where a.tipo = '2'
           and a.activo = true
           and a.has_variants = true
           and not exists (
               select 1 from articulo_variants v
               where v.articulo = a.id and v.activo = true
           )
           and ($1::varchar is null or a.empresa = $1::varchar)
         order by e.nombre_comercial, a.nombre`,
    )

    await report(
        'Variantes ACTIVAS sin relación en una sucursal donde el artículo está activo',
        `select e.nombre_comercial, s.codigo as sucursal, a.nombre as articulo, v.nombre as variante
         from articulos a
         join empresas e on e.id = a.empresa
         join articulo_variants v on v.articulo = a.id and v.activo = true
         join sucursales s on s.empresa = a.empresa and s.activo = true
         join sucursal_articulos sa
           on sa.articulo = a.id and sa.sucursal = s.id and sa.estado = true
         where a.tipo = '2'
           and a.activo = true
           and not exists (
               select 1 from sucursal_articulo_variants sav
               where sav.articulo_variant = v.id and sav.sucursal = s.id
           )
           and ($1::varchar is null or a.empresa = $1::varchar)
         order by e.nombre_comercial, s.codigo, a.nombre, v.nombre`,
    )

    await report(
        'Artículos ACTIVOS sin relación en una sucursal',
        `select e.nombre_comercial, s.codigo as sucursal, count(*)::int as n
         from articulos a
         join empresas e on e.id = a.empresa
         join sucursales s on s.empresa = a.empresa and s.activo = true
         where a.tipo = '2'
           and a.activo = true
           and not exists (
               select 1 from sucursal_articulos sa
               where sa.articulo = a.id and sa.sucursal = s.id
           )
           and ($1::varchar is null or a.empresa = $1::varchar)
         group by e.nombre_comercial, s.codigo
         order by e.nombre_comercial, s.codigo`,
    )

    await report(
        'Combos ACTIVOS sin componentes',
        `select a.empresa, e.nombre_comercial, a.id, a.nombre
         from articulos a
         join empresas e on e.id = a.empresa
         where a.is_combo = true
           and a.activo = true
           and not exists (
               select 1 from combo_articulos ca
               where ca.articulo_principal = a.id
           )
           and ($1::varchar is null or a.empresa = $1::varchar)
         order by e.nombre_comercial, a.nombre`,
    )

    await report(
        'Productos ACTIVOS sin precio (sin variantes)',
        `select a.empresa, e.nombre_comercial, a.id, a.nombre
         from articulos a
         join empresas e on e.id = a.empresa
         where a.tipo = '2'
           and a.activo = true
           and a.has_variants = false
           and a.variants_different_prices = false
           and a.precio_venta is null
           and ($1::varchar is null or a.empresa = $1::varchar)
         order by e.nombre_comercial, a.nombre`,
    )

    await report(
        'Variantes ACTIVAS sin precio (productos con precios por variante)',
        `select a.empresa, e.nombre_comercial, a.nombre as articulo, v.nombre as variante
         from articulos a
         join empresas e on e.id = a.empresa
         join articulo_variants v on v.articulo = a.id and v.activo = true
         where a.tipo = '2'
           and a.activo = true
           and a.variants_different_prices = true
           and v.price is null
           and ($1::varchar is null or a.empresa = $1::varchar)
         order by e.nombre_comercial, a.nombre, v.nombre`,
    )

    await report(
        'Artículos sin variantes con más de una fila de variante',
        `select a.empresa, e.nombre_comercial, a.id, a.nombre, count(*)::int as n
         from articulos a
         join empresas e on e.id = a.empresa
         join articulo_variants v on v.articulo = a.id
         where a.has_variants = false
           and ($1::varchar is null or a.empresa = $1::varchar)
         group by a.empresa, e.nombre_comercial, a.id, a.nombre
         having count(*) > 1
         order by n desc`,
    )

    await report(
        'Variantes huérfanas (artículo inexistente)',
        `select v.id, v.articulo, v.empresa
         from articulo_variants v
         left join articulos a on a.id = v.articulo
         where a.id is null
           and ($1::varchar is null or v.empresa = $1::varchar)`,
    )

    await report(
        'Relaciones de sucursal con artículo distinto al de la variante',
        `select sav.id, sav.sucursal, sav.articulo, sav.articulo_variant, v.articulo as articulo_real
         from sucursal_articulo_variants sav
         join articulo_variants v on v.id = sav.articulo_variant
         where sav.articulo <> v.articulo
           and ($1::varchar is null or sav.empresa = $1::varchar)`,
    )
} finally {
    await client.end()
}
