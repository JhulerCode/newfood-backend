import {
    TransaccionRepository,
    CajaAperturaRepository,
    TransaccionItemRepository,
    KardexRepository,
    ComprobanteRepository,
} from '#db/repositories.js'
import { arrayMap } from '#store/system.js'
import { resUpdateFalse } from '#http/helpers.js'
import sequelize from '#db/sequelize.js'
import { Op } from 'sequelize'
import { emitToSucursal } from '#infrastructure/socket.js'
import { normalizeMovementItems } from '#core/articulos/sArticuloVariants.js'
import { validarPreciosItems } from '#core/articulos/sPreciosCanal.js'

const find = async (req, res) => {
    try {
        const { empresa } = req.user
        const qry = req.query.qry ? JSON.parse(req.query.qry) : null

        qry.fltr.empresa = { op: 'Es', val: empresa }

        const data = await TransaccionRepository.find(qry, true)

        if (data.length > 0) {
            const venta_canalesMap = arrayMap('venta_canales')
            const pago_condicionesMap = arrayMap('pago_condiciones')
            const transaccion_estadosMap = arrayMap('transaccion_estados')
            const estados = arrayMap('estados')

            for (const a of data) {
                if (qry?.cols?.includes('venta_canal'))
                    a.venta_canal1 = venta_canalesMap[a.venta_canal]
                if (qry?.cols?.includes('pago_condicion'))
                    a.pago_condicion1 = pago_condicionesMap[a.pago_condicion]
                if (qry?.cols?.includes('estado')) a.estado1 = transaccion_estadosMap[a.estado]
                if (qry?.cols?.includes('venta_facturado'))
                    a.venta_facturado1 = estados[a.venta_facturado]
                if (qry?.cols?.includes('venta_entregado'))
                    a.venta_entregado1 = estados[a.venta_entregado]
            }
        }

        res.json({ code: 0, data })
    } catch (error) {
        res.status(500).json({ code: -1, msg: error.message, error })
    }
}

const findById = async (req, res) => {
    try {
        const { id } = req.params

        const qry = req.query.qry ? JSON.parse(req.query.qry) : null
        const data = await TransaccionRepository.find({ id, ...qry }, true)

        if (data) {
            const pago_condicionesMap = arrayMap('pago_condiciones')
            const transaccion_estadosMap = arrayMap('transaccion_estados')
            const venta_canalesMap = arrayMap('venta_canales')

            data.pago_condicion1 = pago_condicionesMap[data.pago_condicion]
            data.estado1 = transaccion_estadosMap[data.estado]

            if (data.tipo == 2) {
                data.venta_canal1 = venta_canalesMap[data.venta_canal]

                if (data.venta_canal == 1 && data.venta_mesa1) {
                    data.atencion = `${data.venta_mesa1.salon1.nombre} - ${data.venta_mesa1.nombre}`
                } else {
                    data.atencion = data.venta_canal1?.nombre || ''
                }
            }
        }

        res.json({ code: 0, data })
    } catch (error) {
        res.status(500).json({ code: -1, msg: error.message, error })
    }
}

const create = async (req, res) => {
    const transaction = await sequelize.transaction()

    try {
        const { colaborador, empresa } = req.user
        const {
            tipo,
            fecha,
            socio,
            pago_condicion,
            monto,
            observacion,
            estado,
            anulado_motivo,
            compra_comprobante,
            compra_comprobante_serie,
            compra_comprobante_correlativo,
            venta_codigo,
            venta_canal,
            venta_mesa,
            venta_pago_metodo,
            venta_pago_con,
            venta_socio_datos,
            venta_entregado,
            transaccion_items,
        } = req.body

        // --- VALIDAR PRECIOS DEL CANAL --- //
        if (tipo == 2 && venta_canal) {
            await validarPreciosItems(transaccion_items, {
                empresa,
                sucursal: req.sucursal.id,
                canal: venta_canal,
                transaction,
            })
        }

        // --- VERIFY SI LA MESA YA TIENE UN PEDIDO ABIERTO --- //
        if (tipo == 2 && venta_canal == 1 && venta_mesa) {
            const pedidoActivo = await findPedidoActivoMesa({
                empresa,
                sucursal: req.sucursal.id,
                venta_mesa,
                transaction,
            })

            if (pedidoActivo) {
                await transaction.rollback()
                res.json({
                    code: 1,
                    msg: `La mesa ya tiene un pedido abierto (N° ${pedidoActivo.venta_codigo || pedidoActivo.id})`,
                })
                return
            }
        }

        const normalizedItems = await normalizeMovementItems(
            transaccion_items,
            empresa,
            transaction,
            { sucursal: req.sucursal.id, requireAvailable: true },
        )

        let caja_apertura = {}

        if (tipo == 2) {
            // --- VERIFY SI CAJA ESTÁ APERTURADA --- //
            const qry = {
                fltr: {
                    estado: { op: 'Es', val: '1' },
                    sucursal: { op: 'Es', val: req.sucursal.id },
                    empresa: { op: 'Es', val: empresa },
                },
            }

            const caja_aperturas = await CajaAperturaRepository.find(qry, true)

            if (caja_aperturas.length == 0) {
                await transaction.rollback()
                res.json({ code: 1, msg: 'La caja no está aperturada, no puede generar pedidos' })
                return
            }

            caja_apertura = caja_aperturas[0]
        }

        // --- CREAR --- //
        const nuevo = await TransaccionRepository.create(
            {
                tipo,
                fecha,
                socio,

                pago_condicion,
                monto,

                observacion,
                estado,

                compra_comprobante,
                compra_comprobante_serie,
                compra_comprobante_correlativo,

                venta_codigo,
                venta_canal,
                venta_mesa,
                venta_pago_metodo,
                venta_pago_con,
                venta_socio_datos,

                caja_apertura: caja_apertura.id,
                sucursal: req.sucursal.id,
                empresa,
                createdBy: colaborador,
            },
            transaction,
        )

        // --- GUARDAR ITEMS --- //
        const items = normalizedItems.map((a) => ({
            id: a.id,
            articulo: a.articulo,
            articulo_variant: a.articulo_variant,
            cantidad: a.cantidad,

            pu: a.pu,
            igv_afectacion: a.igv_afectacion,
            igv_porcentaje: a.igv_porcentaje,

            observacion: a.observacion,
            has_receta: a.has_receta,
            receta_insumos: a.receta_insumos,
            is_combo: a.is_combo,
            combo_articulos: a.combo_articulos,

            transaccion: nuevo.id,
            sucursal: req.sucursal.id,
            empresa,
            createdBy: colaborador,
        }))

        await TransaccionItemRepository.createBulk(items, transaction)

        if (tipo == 1) {
            // --- GUARAR KARDEX --- //
            const kardexItems = normalizedItems.map((a) => ({
                tipo,
                fecha,

                articulo: a.articulo,
                articulo_variant: a.articulo_variant,
                cantidad: a.cantidad,

                transaccion: nuevo.id,
                transaccion_item: a.id,

                sucursal: req.sucursal.id,
                empresa,
                createdBy: colaborador,
            }))

            await KardexRepository.createBulk(kardexItems, transaction)

        }

        await transaction.commit()

        // --- DEVOLVER --- //
        const data = await loadOne(nuevo.id)
        if (data?.tipo == 2) emitToSucursal(req.sucursal.id, 'vComanda:crear', data)
        res.json({ code: 0, data })
    } catch (error) {
        await transaction.rollback()

        if (error.code === 'PRECIO_INVALIDO') {
            return res.json({ code: 1, msg: error.message })
        }

        res.status(500).json({ code: -1, msg: error.message, error })
    }
}

const update = async (req, res) => {
    const transaction = await sequelize.transaction()

    try {
        const { colaborador, empresa } = req.user
        const { id } = req.params
        const {
            tipo,
            fecha,
            socio,
            pago_condicion,
            monto,
            observacion,
            estado,
            anulado_motivo,
            compra_comprobante,
            compra_comprobante_serie,
            compra_comprobante_correlativo,
            venta_codigo,
            venta_canal,
            venta_mesa,
            venta_pago_metodo,
            venta_pago_con,
            venta_socio_datos,
            venta_entregado,
            transaccion_items,
            edit_type,
        } = req.body

        // --- VALIDAR PRECIOS DEL CANAL --- //
        if (tipo == 2 && venta_canal && edit_type != 'only_detalles') {
            const pedidoActual = await TransaccionRepository.model.findOne({
                where: { id, empresa },
                attributes: ['venta_canal'],
                transaction,
            })
            const itemsActuales = await TransaccionItemRepository.model.findAll({
                where: { transaccion: id, empresa },
                attributes: ['articulo', 'articulo_variant', 'pu'],
                transaction,
            })
            const preciosExistentes = new Map(
                itemsActuales.map((item) => [
                    item.articulo_variant || item.articulo,
                    item.pu,
                ]),
            )
            const mismoCanal =
                pedidoActual &&
                String(pedidoActual.venta_canal) == String(venta_canal)

            await validarPreciosItems(transaccion_items, {
                empresa,
                sucursal: req.sucursal.id,
                canal: venta_canal,
                transaction,
                preciosExistentes: mismoCanal ? preciosExistentes : null,
            })
        }

        // --- VERIFY SI LA MESA DESTINO YA TIENE OTRO PEDIDO ABIERTO --- //
        if (tipo == 2 && venta_canal == 1 && venta_mesa) {
            const pedidoActivo = await findPedidoActivoMesa({
                empresa,
                sucursal: req.sucursal.id,
                venta_mesa,
                excluirId: id,
                transaction,
            })

            if (pedidoActivo) {
                await transaction.rollback()
                res.json({
                    code: 1,
                    msg: `La mesa ya tiene un pedido abierto (N° ${pedidoActivo.venta_codigo || pedidoActivo.id})`,
                })
                return
            }
        }

        const normalizedItems = await normalizeMovementItems(
            transaccion_items || [],
            empresa,
            transaction,
            { sucursal: req.sucursal.id, requireAvailable: true },
        )

        const updated = await TransaccionRepository.update(
            { id, empresa },
            {
                tipo,
                fecha,
                socio,
                pago_condicion,
                monto,
                observacion,
                estado,
                anulado_motivo,
                compra_comprobante,
                compra_comprobante_serie,
                compra_comprobante_correlativo,
                venta_codigo,
                venta_canal,
                venta_mesa,
                venta_pago_metodo,
                venta_pago_con,
                venta_socio_datos,
                venta_entregado,
                updatedBy: colaborador,
            },
            transaction,
        )

        if (updated == false) {
            await transaction.rollback()
            return resUpdateFalse(res)
        }

        if (tipo == 2 && edit_type != 'only_detalles') {
            await TransaccionItemRepository.delete({ transaccion: id, empresa }, transaction)

            // --- GUARDAR ITEMS --- //
            const items = normalizedItems.map((a) => ({
                articulo: a.articulo,
                articulo_variant: a.articulo_variant,
                cantidad: a.cantidad,

                pu: a.pu,
                igv_afectacion: a.igv_afectacion,
                igv_porcentaje: a.igv_porcentaje,

                observacion: a.observacion,
                has_receta: a.has_receta,
                receta_insumos: a.receta_insumos,
                is_combo: a.is_combo,
                combo_articulos: a.combo_articulos,

                transaccion: id,
                sucursal: req.sucursal.id,
                empresa,
                createdBy: colaborador,
            }))

            await TransaccionItemRepository.createBulk(items, transaction)
        }

        await transaction.commit()

        const data = await loadOne(id)
        if (data?.tipo == 2) emitToSucursal(req.sucursal.id, 'vComanda:editar', data)

        res.json({ code: 0, data })
    } catch (error) {
        await transaction.rollback()

        if (error.code === 'PRECIO_INVALIDO') {
            return res.json({ code: 1, msg: error.message })
        }

        res.status(500).json({ code: -1, msg: error.message, error })
    }
}

const delet = async (req, res) => {
    const transaction = await sequelize.transaction()

    try {
        const { empresa } = req.user
        const { id } = req.params
        const transactionModel = await TransaccionRepository.model.findOne({
            where: { id, empresa },
            attributes: ['id', 'tipo', 'venta_canal', 'venta_mesa'],
            transaction,
        })
        if (!transactionModel) {
            await transaction.rollback()
            return res.status(404).json({ code: 1, msg: 'Transacción no encontrada' })
        }
        const eliminado = transactionModel.toJSON()
        await KardexRepository.delete({ transaccion: id, empresa }, transaction)
        await TransaccionItemRepository.delete({ transaccion: id, empresa }, transaction)
        await TransaccionRepository.delete({ id, empresa }, transaction)

        await transaction.commit()

        if (eliminado.tipo == 2) {
            emitToSucursal(req.sucursal.id, 'vPedidos:eliminar', eliminado)
        }

        res.json({ code: 0 })
    } catch (error) {
        await transaction.rollback()

        if (error.code === 'PRECIO_INVALIDO') {
            return res.json({ code: 1, msg: error.message })
        }

        res.status(500).json({ code: -1, msg: error.message, error })
    }
}

// --- Para ventas --- //
const anular = async (req, res) => {
    try {
        const { colaborador, empresa } = req.user
        const { id } = req.params
        const { anulado_motivo, item } = req.body

        const qry = {
            fltr: {
                transaccion: { op: 'Es', val: id },
                empresa: { op: 'Es', val: empresa },
            },
        }
        const comprobantes = await ComprobanteRepository.find(qry)

        if (comprobantes.length > 0) {
            res.json({ code: 1, msg: 'No se puedee anular, el pedido ya tiene comprobantes' })
            return
        }

        await TransaccionRepository.update(
            { id, empresa },
            {
                estado: 0,
                anulado_motivo,
                updatedBy: colaborador,
            },
        )

        // --- DEVOLVER --- //
        const data = await loadOne(id)
        if (data?.tipo == 2) emitToSucursal(req.sucursal.id, 'vPedidos:anular', data)

        res.json({ code: 0, data })
    } catch (error) {
        res.status(500).json({ code: -1, msg: error.message, error })
    }
}

const addProductos = async (req, res) => {
    const transaction = await sequelize.transaction()

    try {
        const { colaborador, empresa } = req.user
        const { id } = req.params
        const { monto, transaccion_items } = req.body
        const pedido = await TransaccionRepository.model.findOne({
            where: { id, empresa },
            attributes: ['venta_canal'],
            transaction,
        })

        if (pedido?.venta_canal) {
            await validarPreciosItems(transaccion_items, {
                empresa,
                sucursal: req.sucursal.id,
                canal: pedido.venta_canal,
                transaction,
            })
        }

        const normalizedItems = await normalizeMovementItems(
            transaccion_items,
            empresa,
            transaction,
            { sucursal: req.sucursal.id, requireAvailable: true },
        )

        const items = normalizedItems.map((a) => ({
            articulo: a.articulo,
            articulo_variant: a.articulo_variant,
            cantidad: a.cantidad,

            pu: a.pu,
            igv_afectacion: a.igv_afectacion,
            igv_porcentaje: a.igv_porcentaje,

            observacion: a.observacion,
            has_receta: a.has_receta,
            receta_insumos: a.receta_insumos,
            is_combo: a.is_combo,
            combo_articulos: a.combo_articulos,

            transaccion: id,
            sucursal: req.sucursal.id,
            empresa,
            createdBy: colaborador,
        }))

        await TransaccionItemRepository.createBulk(items, transaction)

        await TransaccionRepository.update(
            { id, empresa },
            {
                monto: sequelize.literal(`COALESCE(monto, 0) + ${monto}`),
                updatedBy: colaborador,
            },
            transaction,
        )

        await transaction.commit()

        // --- DEVOLVER --- //
        const data = await loadOne(id)
        if (data?.tipo == 2) emitToSucursal(req.sucursal.id, 'vComanda:addProductos', data)
        res.json({ code: 0, data })
    } catch (error) {
        await transaction.rollback()

        if (error.code === 'PRECIO_INVALIDO') {
            return res.json({ code: 1, msg: error.message })
        }

        res.status(500).json({ code: -1, msg: error.message, error })
    }
}

const eliminarProducto = async (req, res) => {
    const transaction = await sequelize.transaction()

    try {
        const { colaborador, empresa } = req.user
        const { id } = req.params
        const { transaccion_item } = req.body

        const item = await TransaccionItemRepository.find(
            {
                fltr: {
                    id: { op: 'Es', val: transaccion_item },
                    transaccion: { op: 'Es', val: id },
                    empresa: { op: 'Es', val: empresa },
                },
                cols: ['cantidad', 'pu'],
            },
            true,
        )

        if (item.length == 0) {
            await transaction.rollback()
            return res.status(404).json({ code: -1, msg: 'Producto no encontrado en el pedido' })
        }

        console.log('item', item)
        const monto = Number(item[0].cantidad) * Number(item[0].pu)

        await KardexRepository.delete({ transaccion_item }, transaction)
        await TransaccionItemRepository.delete({ id: transaccion_item }, transaction)
        console.log(sequelize.literal(`COALESCE(monto, 0) - ${monto}`))
        await TransaccionRepository.update(
            { id, empresa },
            {
                monto: sequelize.literal(`COALESCE(monto, 0) - ${monto}`),
                updatedBy: colaborador,
            },
            transaction,
        )

        await transaction.commit()

        const data = await loadOne(id)
        if (data?.tipo == 2) emitToSucursal(req.sucursal.id, 'vComanda:editar', data)
        res.json({ code: 0, data })
    } catch (error) {
        await transaction.rollback()
        res.status(500).json({ code: -1, msg: error.message, error })
    }
}

const cambiarMesa = async (req, res) => {
    const transaction = await sequelize.transaction()

    try {
        const { colaborador, empresa } = req.user
        const { id } = req.params
        const { venta_mesa } = req.body

        // --- VERIFY SI LA MESA DESTINO YA TIENE OTRO PEDIDO ABIERTO --- //
        const pedidoActivo = await findPedidoActivoMesa({
            empresa,
            sucursal: req.sucursal.id,
            venta_mesa,
            excluirId: id,
            transaction,
        })

        if (pedidoActivo) {
            await transaction.rollback()
            res.json({
                code: 1,
                msg: `La mesa ya tiene un pedido abierto (N° ${pedidoActivo.venta_codigo || pedidoActivo.id})`,
            })
            return
        }

        await TransaccionRepository.update(
            { id, empresa },
            {
                venta_mesa,
                updatedBy: colaborador,
            },
            transaction,
        )

        await transaction.commit()

        const data = await loadOne(id)
        if (data?.tipo == 2) emitToSucursal(req.sucursal.id, 'mCambiarMesa:cambiar', data)

        res.json({ code: 0, data })
    } catch (error) {
        if (!transaction.finished) await transaction.rollback()
        res.status(500).json({ code: -1, msg: error.message, error })
    }
}

const entregar = async (req, res) => {
    try {
        const { colaborador } = req.user
        const { id } = req.params

        // --- ENTREGAR Y FINALIZAR --- //
        await TransaccionRepository.update(
            { id },
            {
                venta_entregado: true,
                estado: 2,
                updatedBy: colaborador,
            },
        )

        const data = await loadOne(id)
        if (data?.tipo == 2) emitToSucursal(req.sucursal.id, 'vPedidos:entregar', data)

        res.json({ code: 0, data })
    } catch (error) {
        res.status(500).json({ code: -1, msg: error.message, error })
    }
}

const entregarBulk = async (req, res) => {
    try {
        const { colaborador } = req.user
        const { ids } = req.body

        // --- ENTREGAR Y FINALIZAR --- //
        await TransaccionRepository.update(
            { id: ids },
            {
                venta_entregado: true,
                estado: 2,
                updatedBy: colaborador,
            },
        )

        emitToSucursal(req.sucursal.id, 'vPedidos:entregarBulk', ids)

        res.json({ code: 0 })
    } catch (error) {
        res.status(500).json({ code: -1, msg: error.message, error })
    }
}

// --- Helpers --- //
async function findPedidoActivoMesa({ empresa, sucursal, venta_mesa, excluirId, transaction }) {
    if (!venta_mesa) return null

    const where = {
        empresa,
        tipo: 2,
        venta_canal: '1',
        venta_mesa,
        estado: '1',
    }

    if (sucursal) where.sucursal = sucursal
    if (excluirId) where.id = { [Op.ne]: excluirId }

    return await TransaccionRepository.model.findOne({
        where,
        attributes: ['id', 'venta_codigo', 'venta_mesa'],
        transaction,
        lock: transaction.LOCK.UPDATE,
    })
}

async function loadOne(id) {
    let data = await TransaccionRepository.find(
        {
            id,
            sqls: ['comprobantes_monto'],
            incl: ['socio1', 'createdBy1', 'venta_mesa1'],
            iccl: {
                venta_mesa1: {
                    incl: ['salon1'],
                },
            },
        },
        true,
    )

    if (data) {
        const pago_condicionesMap = arrayMap('pago_condiciones')
        const transaccion_estadosMap = arrayMap('transaccion_estados')
        const estados = arrayMap('estados')

        data.pago_condicion1 = pago_condicionesMap[data.pago_condicion]
        data.estado1 = transaccion_estadosMap[data.estado]
        data.venta_facturado1 = estados[data.venta_facturado]
        data.venta_entregado1 = estados[data.venta_entregado]
    }

    return data
}

export default {
    create,
    update,
    find,
    findById,
    delet,

    addProductos,
    eliminarProducto,
    anular,
    cambiarMesa,
    entregar,
    entregarBulk,
}
