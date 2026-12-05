// Reglas puras de precios por canal de venta.
// Este archivo no debe importar base de datos para poder probarse de forma aislada.

export const DIAS_SEMANA = [
    'DOMINGO',
    'LUNES',
    'MARTES',
    'MIÉRCOLES',
    'JUEVES',
    'VIERNES',
    'SÁBADO',
]

export const VENTA_CANALES_DEFAULT = [
    { id: '1', nombre: 'SALÓN' },
    { id: '2', nombre: 'PARA LLEVAR' },
    { id: '3', nombre: 'DELIVERY' },
    { id: '4', nombre: 'VENTA DIRECTA' },
]

export function normalizarPrecio(value) {
    if (value === null || value === undefined || value === '') return null
    const numero = Number(value)
    if (!Number.isFinite(numero) || numero < 0) return undefined
    return numero
}

/**
 * Normaliza la configuración de un canal:
 * { estandar: number|null, dias: [{ id, dia, pu }] | null }
 * Devuelve undefined cuando algún valor es inválido.
 */
export function normalizarConfigPrecios({ estandar, dias } = {}) {
    const estandarNorm = normalizarPrecio(estandar)
    if (estandarNorm === undefined) return undefined

    const byDay = new Map()
    if (Array.isArray(dias)) {
        for (const item of dias) {
            const day = Number(item?.id)
            if (!Number.isInteger(day) || day < 0 || day > 6) return undefined
            byDay.set(day, item)
        }
    }

    const diasNorm = DIAS_SEMANA.map((dia, id) => {
        const raw = byDay.get(id)?.pu
        const pu = normalizarPrecio(raw)
        if (pu === undefined) return undefined
        return { id, dia, pu }
    })

    if (diasNorm.some((item) => item === undefined)) return undefined

    return { estandar: estandarNorm, dias: diasNorm }
}

export function precioBase(articulo = {}, variante = {}) {
    const base = articulo.variants_different_prices ? variante.price : articulo.precio_venta
    return base === null || base === undefined || base === '' ? null : Number(base)
}

function normDia(value) {
    if (value === null || value === undefined) return null
    const dia = Number(value)
    return Number.isInteger(dia) ? dia : null
}

/**
 * Resuelve el precio de una variante en un canal y día.
 *
 * preciosCanal: { [canal]: [{ dia: number|null, precio: number }] }
 *
 * Prioridad:
 *   promo del día en el canal > precio estándar del canal > precio base.
 *
 * La columna legacy precios_semana ya no participa en la resolución.
 */
export function resolverPrecio(preciosCanal, canal, dia, base) {
    const filas = preciosCanal?.[String(canal)] || []

    if (filas.length > 0) {
        const promo = filas.find((fila) => normDia(fila.dia) === Number(dia))
        if (promo) return Number(promo.precio)

        const estandar = filas.find((fila) => normDia(fila.dia) === null)
        if (estandar) return Number(estandar.precio)
    }

    return base
}

/**
 * Construye el arreglo de 7 días que consume el POS.
 * Devuelve null cuando el canal no tiene promociones configuradas.
 */
export function construirPreciosSemana(preciosCanal, canal) {
    const filas = preciosCanal?.[String(canal)] || []
    const promos = filas.filter((fila) => normDia(fila.dia) !== null)

    if (promos.length == 0) return null

    return DIAS_SEMANA.map((dia, id) => {
        const fila = promos.find((item) => normDia(item.dia) === id)
        return { id, dia, pu: fila ? Number(fila.precio) : null }
    })
}

export function canalTieneConfiguracion(preciosCanal, canal) {
    return (preciosCanal?.[String(canal)] || []).length > 0
}
