/**
 * Migración: replica la disponibilidad de una sucursal origen (CHANCAS) en una
 * sucursal destino (FICUS).
 *
 * Para todos los artículos activos de la empresa que están activos en la
 * sucursal origen:
 *   1. Crea la relación faltante en la sucursal destino.
 *   2. Reactiva la relación si existiera desactivada.
 *   3. Crea la relación faltante de cada variante activa en origen.
 *   4. Reactiva la relación de variante si existiera desactivada.
 *
 * No elimina ni desactiva nada: las variantes inactivas en origen se dejan
 * como están en destino.
 *
 * Es idempotente: puede ejecutarse más de una vez sin duplicar relaciones.
 *
 * Uso:
 *   node src/infrastructure/db/migrations/20261130_mirror_chancas_to_ficus.js
 *   EMPRESA_ID=<id> ORIGEN=CHANCAS DESTINO=FICUS node src/infrastructure/db/migrations/20261130_mirror_chancas_to_ficus.js
 */
import pg from 'pg'
import config from '../../../config.js'

const client = new pg.Client({ connectionString: config.dbUri })
await client.connect()

try {
    const empresaId = process.env.EMPRESA_ID || '9af768e5-b712-4e73-b114-89cec50023fa'
    const origenCodigo = process.env.ORIGEN || 'CHANCAS'
    const destinoCodigo = process.env.DESTINO || 'FICUS'

    await client.query('begin')

    const sucursales = await client.query(
        `select id, codigo
         from sucursales
         where empresa = $1::varchar and codigo in ($2::varchar, $3::varchar)`,
        [empresaId, origenCodigo, destinoCodigo],
    )

    const origen = sucursales.rows.find((s) => s.codigo === origenCodigo)
    const destino = sucursales.rows.find((s) => s.codigo === destinoCodigo)

    if (!origen || !destino) {
        throw new Error(
            `No se encontraron las sucursales ${origenCodigo}/${destinoCodigo} para la empresa ${empresaId}`,
        )
    }

    // 1. Artículos activos en origen sin relación en destino.
    const articulosCreados = await client.query(
        `insert into sucursal_articulos
             (id, sucursal, articulo, estado, empresa, "createdAt", "updatedAt")
         select gen_random_uuid()::text, $3::varchar, a.id, true, a.empresa, now(), now()
         from articulos a
         join sucursal_articulos sa_origen
           on sa_origen.articulo = a.id
          and sa_origen.sucursal = $2::varchar
          and sa_origen.empresa = a.empresa
          and sa_origen.estado = true
         where a.empresa = $1::varchar
           and a.tipo = '2'
           and a.activo = true
           and not exists (
               select 1 from sucursal_articulos sa_destino
               where sa_destino.sucursal = $3::varchar and sa_destino.articulo = a.id
           )`,
        [empresaId, origen.id, destino.id],
    )

    // 2. Relaciones de artículo existentes pero desactivadas en destino.
    const articulosReactivados = await client.query(
        `update sucursal_articulos sa_destino
         set estado = true, "updatedAt" = now()
         from articulos a
         join sucursal_articulos sa_origen
           on sa_origen.articulo = a.id
          and sa_origen.sucursal = $2::varchar
          and sa_origen.empresa = a.empresa
          and sa_origen.estado = true
         where sa_destino.sucursal = $3::varchar
           and sa_destino.articulo = a.id
           and sa_destino.estado = false
           and a.empresa = $1::varchar
           and a.tipo = '2'
           and a.activo = true`,
        [empresaId, origen.id, destino.id],
    )

    // 3. Variantes activas en origen sin relación en destino.
    const variantesCreadas = await client.query(
        `insert into sucursal_articulo_variants
             (id, sucursal, articulo, articulo_variant, estado, empresa, "createdAt", "updatedAt")
         select gen_random_uuid()::text, $3::varchar, v.articulo, v.id, true, a.empresa, now(), now()
         from articulos a
         join articulo_variants v on v.articulo = a.id and v.activo = true
         join sucursal_articulos sa_origen
           on sa_origen.articulo = a.id
          and sa_origen.sucursal = $2::varchar
          and sa_origen.empresa = a.empresa
          and sa_origen.estado = true
         join sucursal_articulo_variants sav_origen
           on sav_origen.articulo_variant = v.id
          and sav_origen.sucursal = $2::varchar
          and sav_origen.empresa = a.empresa
          and sav_origen.estado = true
         where a.empresa = $1::varchar
           and a.tipo = '2'
           and a.activo = true
           and not exists (
               select 1 from sucursal_articulo_variants sav_destino
               where sav_destino.sucursal = $3::varchar and sav_destino.articulo_variant = v.id
           )`,
        [empresaId, origen.id, destino.id],
    )

    // 4. Relaciones de variante existentes pero desactivadas en destino.
    const variantesReactivadas = await client.query(
        `update sucursal_articulo_variants sav_destino
         set estado = true, "updatedAt" = now()
         from articulos a
         join articulo_variants v on v.articulo = a.id and v.activo = true
         join sucursal_articulos sa_origen
           on sa_origen.articulo = a.id
          and sa_origen.sucursal = $2::varchar
          and sa_origen.empresa = a.empresa
          and sa_origen.estado = true
         join sucursal_articulo_variants sav_origen
           on sav_origen.articulo_variant = v.id
          and sav_origen.sucursal = $2::varchar
          and sav_origen.empresa = a.empresa
          and sav_origen.estado = true
         where sav_destino.sucursal = $3::varchar
           and sav_destino.articulo_variant = v.id
           and sav_destino.estado = false
           and a.empresa = $1::varchar
           and a.tipo = '2'
           and a.activo = true`,
        [empresaId, origen.id, destino.id],
    )

    await client.query('commit')

    console.log(`Empresa: ${empresaId}`)
    console.log(`Origen: ${origenCodigo} | Destino: ${destinoCodigo}`)
    console.log(`Artículos creados en destino: ${articulosCreados.rowCount}`)
    console.log(`Artículos reactivados en destino: ${articulosReactivados.rowCount}`)
    console.log(`Variantes creadas en destino: ${variantesCreadas.rowCount}`)
    console.log(`Variantes reactivadas en destino: ${variantesReactivadas.rowCount}`)
} catch (error) {
    await client.query('rollback')
    throw error
} finally {
    await client.end()
}
