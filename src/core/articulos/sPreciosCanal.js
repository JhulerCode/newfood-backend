import { Op } from 'sequelize'
import {
    ArticuloPrecioCanalRepository,
    ArticuloRepository,
    ArticuloVariantRepository,
    SucursalRepository,
} from '#db/repositories.js'
import dayjs from '#shared/dayjs.js'
import {
    construirPreciosSemana,
    normalizarConfigPrecios,
    precioBase,
    resolverPrecio,
} from './sPreciosCanalCore.js'

export class PrecioInvalidoError extends Error {
    constructor(message) {
        super(message)
        this.name = 'PrecioInvalidoError'
        this.code = 'PRECIO_INVALIDO'
    }
}

/**
 * Devuelve un Map: articulo_variant -> { [canal]: [{ dia, precio }] }
 */
export async function cargarPreciosCanal({
    empresa,
    sucursal,
    variantIds,
    canales,
    transaction,
} = {}) {
    const map = new Map()
    if (!Array.isArray(variantIds) || variantIds.length == 0) return map

    const where = {
        empresa,
        articulo_variant: { [Op.in]: variantIds },
    }

    if (sucursal) where.sucursal = sucursal
    if (Array.isArray(canales) && canales.length > 0) {
        where.canal = { [Op.in]: canales.map(String) }
    }

    const rows = await ArticuloPrecioCanalRepository.model.findAll({
        where,
        attributes: ['articulo_variant', 'canal', 'dia', 'precio', 'sucursal'],
        raw: true,
        transaction,
    })

    for (const row of rows) {
        if (!map.has(row.articulo_variant)) map.set(row.articulo_variant, {})
        const canalesMap = map.get(row.articulo_variant)
        const canal = String(row.canal)
        if (!canalesMap[canal]) canalesMap[canal] = []
        canalesMap[canal].push({ dia: row.dia, precio: Number(row.precio) })
    }

    return map
}

export function precioEfectivo(
    articulo,
    variante,
    preciosCanal,
    canal,
    dia = dayjs.tz().day(),
) {
    const base = precioBase(articulo, variante)
    return resolverPrecio(preciosCanal, canal, dia, base)
}

/**
 * Precio y promociones efectivas para la respuesta de /articulos/variants.
 * `precios_semana` solo se devuelve con las promociones del canal; la columna
 * legacy ya no se usa para calcular precios.
 */
export function preciosParaRespuesta(articulo, variante, preciosCanal, canal) {
    const base = precioBase(articulo, variante)

    if (!canal) {
        return {
            precio_venta: base,
            precio_base: base,
            precios_semana: null,
            precios_canal: preciosCanal || {},
        }
    }

    return {
        precio_venta: precioEfectivo(articulo, variante, preciosCanal, canal),
        precio_base: base,
        precios_semana: construirPreciosSemana(preciosCanal, canal),
        precios_canal: preciosCanal || {},
    }
}

export async function listarPreciosCanal({ empresa, articulo, articulo_variant } = {}) {
    if (!articulo && !articulo_variant) {
        throw new Error('Indique el artículo o la variante')
    }

    const where = { empresa }
    if (articulo) where.articulo = articulo
    if (articulo_variant) where.articulo_variant = articulo_variant

    return await ArticuloPrecioCanalRepository.model.findAll({
        where,
        attributes: ['id', 'sucursal', 'articulo', 'articulo_variant', 'canal', 'dia', 'precio'],
        order: [
            ['sucursal', 'ASC'],
            ['canal', 'ASC'],
            ['dia', 'ASC'],
        ],
        raw: true,
    })
}

export async function guardarPreciosCanal(
    {
        empresa,
        colaborador,
        sucursal,
        articulo,
        articulo_variant,
        canal,
        estandar,
        dias,
        aplicar_sucursales = false,
    },
    transaction,
) {
    const config = normalizarConfigPrecios({ estandar, dias })
    if (config === undefined) throw new Error('Los precios por canal no son válidos')
    if (!sucursal) throw new Error('Indique la sucursal')
    if (!articulo || !articulo_variant) throw new Error('Indique el artículo y la variante')
    if (!canal) throw new Error('Indique el canal de venta')

    const variante = await ArticuloVariantRepository.model.findOne({
        where: { id: articulo_variant, articulo, empresa },
        attributes: ['id', 'articulo'],
        transaction,
    })

    if (!variante) throw new Error('La variante no pertenece al artículo indicado')

    let sucursales = [sucursal]

    if (aplicar_sucursales == true) {
        const rows = await SucursalRepository.model.findAll({
            where: { empresa, activo: true },
            attributes: ['id'],
            transaction,
        })
        sucursales = rows.map((row) => row.id)
    } else {
        const row = await SucursalRepository.model.findOne({
            where: { id: sucursal, empresa },
            attributes: ['id'],
            transaction,
        })
        if (!row) throw new Error('La sucursal no pertenece a la empresa')
    }

    const replacedSucursales = sucursales

    await ArticuloPrecioCanalRepository.model.destroy({
        where: {
            empresa,
            sucursal: { [Op.in]: replacedSucursales },
            articulo_variant,
            canal: String(canal),
        },
        transaction,
    })

    const rows = []
    for (const sucursalId of replacedSucursales) {
        if (config.estandar !== null) {
            rows.push({
                empresa,
                sucursal: sucursalId,
                articulo,
                articulo_variant,
                canal: String(canal),
                dia: null,
                precio: config.estandar,
                createdBy: colaborador,
            })
        }

        for (const dia of config.dias) {
            if (dia.pu === null) continue
            rows.push({
                empresa,
                sucursal: sucursalId,
                articulo,
                articulo_variant,
                canal: String(canal),
                dia: dia.id,
                precio: dia.pu,
                createdBy: colaborador,
            })
        }
    }

    if (rows.length > 0) {
        await ArticuloPrecioCanalRepository.model.bulkCreate(rows, { transaction })
    }

    return { sucursales: replacedSucursales, rows: rows.length }
}

/**
 * Valida que el precio enviado por el cliente corresponda al configurado.
 *
 * preciosExistentes permite conservar el precio de ítems que ya estaban en un
 * pedido (snapshot) cuando se edita el pedido.
 */
export async function validarPreciosItems(
    items,
    {
        empresa,
        sucursal,
        canal,
        transaction,
        preciosExistentes = null,
        dia = dayjs.tz().day(),
    } = {},
) {
    if (!canal || !Array.isArray(items) || items.length == 0) return

    const variantIds = [
        ...new Set(items.map((item) => item.articulo_variant || item.articulo).filter(Boolean)),
    ]

    const variantes = await ArticuloVariantRepository.model.findAll({
        where: { id: { [Op.in]: variantIds }, empresa },
        include: [
            {
                model: ArticuloRepository.model,
                as: 'articulo1',
                attributes: [
                    'id',
                    'nombre',
                    'precio_venta',
                    'variants_different_prices',
                    'precios_semana',
                ],
                required: true,
            },
        ],
        transaction,
    })

    const variantesMap = new Map(
        variantes.map((variante) => [variante.id, variante.toJSON()]),
    )
    const preciosMap = await cargarPreciosCanal({
        empresa,
        sucursal,
        variantIds,
        canales: [canal],
        transaction,
    })

    for (const item of items) {
        const variantId = item.articulo_variant || item.articulo
        const variante = variantesMap.get(variantId)
        if (!variante) continue

        const pu = Number(item.pu)

        if (preciosExistentes?.has(variantId)) {
            const anterior = Number(preciosExistentes.get(variantId))
            if (Number.isFinite(anterior) && Math.abs(anterior - pu) < 0.005) continue
        }

        if (!Number.isFinite(pu) || pu < 0) {
            throw new PrecioInvalidoError(
                `El precio de "${nombreVariante(variante)}" no es válido.`,
            )
        }

        const esperado = precioEfectivo(
            variante.articulo1,
            variante,
            preciosMap.get(variantId),
            canal,
            dia,
        )

        if (!Number.isFinite(Number(esperado)) || Math.abs(Number(esperado) - pu) > 0.009) {
            throw new PrecioInvalidoError(
                `El precio de "${nombreVariante(variante)}" cambió. Actualice el pedido (precio actual: S/ ${Number(esperado).toFixed(2)}).`,
            )
        }
    }
}

function nombreVariante(variante) {
    const articulo = variante?.articulo1?.nombre || 'Producto'
    return variante?.nombre ? `${articulo} ${variante.nombre}` : articulo
}

export { normalizarConfigPrecios }
