/**
 * Migración: sincroniza el estado activo de la variante por defecto con su
 * artículo.
 *
 * Los artículos sin variantes (`has_variants = false`) usan una variante por
 * defecto cuyo id coincide con el id del artículo. Si esa variante queda
 * inactiva, el artículo se sigue viendo activo en Ajustes/Combos pero
 * desaparece de la comanda, porque `/api/articulos/variants` filtra por
 * `articulo_variants.activo`.
 *
 * Esta migración deja `articulo_variants.activo = articulos.activo` para todas
 * las variantes por defecto de artículos sin variantes.
 *
 * Es idempotente: puede ejecutarse más de una vez sin efectos adicionales.
 *
 * Uso:
 *   node src/infrastructure/db/migrations/20261130_sync_default_variant_activo.js
 *   EMPRESA_ID=<id> node src/infrastructure/db/migrations/20261130_sync_default_variant_activo.js
 */
import pg from 'pg'
import config from '../../../config.js'

const client = new pg.Client({ connectionString: config.dbUri })
await client.connect()

try {
    const empresaId = process.env.EMPRESA_ID || null

    await client.query('begin')

    const updated = await client.query(
        `update articulo_variants v
         set activo = a.activo, "updatedAt" = now()
         from articulos a
         where v.id = a.id
           and v.articulo = a.id
           and v.empresa = a.empresa
           and a.has_variants = false
           and v.activo is distinct from a.activo
           and ($1::text is null or a.empresa = $1)
         returning a.empresa, a.nombre, a.activo`,
        [empresaId],
    )

    await client.query('commit')

    console.log(`Variantes por defecto sincronizadas: ${updated.rowCount}`)
    for (const row of updated.rows) {
        console.log(`- ${row.empresa} | ${row.nombre} | activo=${row.activo}`)
    }
} catch (error) {
    await client.query('rollback')
    throw error
} finally {
    await client.end()
}
