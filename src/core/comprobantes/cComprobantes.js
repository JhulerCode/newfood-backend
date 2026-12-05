import {
    ComprobanteRepository,
    ComprobanteItemRepository,
    CajaAperturaRepository,
    TransaccionRepository,
    TransaccionItemRepository,
    ComprobanteTipoRepository,
    SocioRepository,
    KardexRepository,
    RecetaInsumoRepository,
    DineroMovimientoRepository,
} from '#db/repositories.js'
import { arrayMap } from '#store/system.js'
import dayjs from '#shared/dayjs.js'
import sequelize from '#db/sequelize.js'
import { normalizeMovementItems } from '#core/articulos/sArticuloVariants.js'
import { validarPreciosItems } from '#core/articulos/sPreciosCanal.js'
import axios from 'axios'
import { randomUUID } from 'node:crypto'

import PdfPrinter from 'pdfmake'
import { numeroATexto } from '#shared/mine.js'

import config from '../../config.js'
import { Resend } from 'resend'
import { comprobanteHtml } from '#shared/layouts.js'
import { emitToSucursal } from '#infrastructure/socket.js'

import { sendDoc, anularDoc, estadoDoc, xmlDoc } from '#shared/sunat/mifact.js'

// Catálogo 07: operaciones gratuitas (retiros / bonificaciones / transferencia gratuita)
const CODIGOS_AFECTACION_GRATUITAS = [
    '11', '12', '13', '14', '15', '16',
    '21',
    '31', '32', '33', '34', '35', '36', '37',
]

// Guarda de descuentos por ítem:
// - Si la operación es gratuita (cortesía), no lleva descuento.
// - El descuento no puede cubrir el importe total de la fila.
function validarDescuentosItems(items) {
    for (const item of items) {
        const afectacion = String(item.igv_afectacion ?? '')
        const esCortesia =
            item.cortesia === true || CODIGOS_AFECTACION_GRATUITAS.includes(afectacion)

        if (esCortesia) {
            item.descuento_tipo = null
            item.descuento_valor = null
            continue
        }

        const tipo = Number(item.descuento_tipo)
        const valor = Number(item.descuento_valor)
        const sinDescuento =
            item.descuento_tipo == null ||
            item.descuento_valor == null ||
            !Number.isFinite(valor) ||
            valor <= 0

        if (sinDescuento) {
            item.descuento_tipo = null
            item.descuento_valor = null
            continue
        }

        if (tipo !== 1 && tipo !== 2) {
            return { error: 'El tipo de descuento no es válido' }
        }

        if (tipo === 1) {
            const importeFila = Number(item.pu) * Number(item.cantidad)
            if (valor >= importeFila) {
                return { error: 'El descuento no puede ser igual o mayor al importe de la fila' }
            }
        } else if (valor >= 100) {
            return { error: 'El descuento no puede ser igual o mayor al 100%' }
        }
    }

    return { error: null }
}

const find = async (req, res) => {
    try {
        const { empresa } = req.user
        const qry = req.query.qry ? JSON.parse(req.query.qry) : null

        qry.fltr.empresa = { op: 'Es', val: empresa }

        const data = await ComprobanteRepository.find(qry, true)

        if (data.length > 0) {
            const pago_condicionesMap = arrayMap('pago_condiciones')
            const comprobante_tiposMap = arrayMap('comprobante_tipos')
            const comprobante_estadosMap = arrayMap('comprobante_estados')

            for (const a of data) {
                if (qry?.cols?.includes('pago_condicion'))
                    a.pago_condicion1 = pago_condicionesMap[a.pago_condicion]
                if (qry?.cols?.includes('estado')) a.estado1 = comprobante_estadosMap[a.estado]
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
        const data = await getComprobante(id)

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
            fecha_emision,
            doc_tipo,
            socio,
            pago_condicion,
            estado,
            // sub_total_ventas, anticipos, descuentos, valor_venta,
            // isc, igv, icbper, otros_cargos, otros_tributos,
            gravado,
            exonerado,
            inafecto,
            gratuito,
            descuentos,
            igv,
            isc,
            icbper,
            monto,
            nota,
            comprobante_items: comprobanteItemsInput,
            transaccion1,
            pago_metodos,
        } = req.body
        let { transaccion } = req.body

        // --- VALIDAR PRECIOS EN VENTA DIRECTA (POS) --- //
        if (String(transaccion1?.venta_canal) === '4') {
            await validarPreciosItems(comprobanteItemsInput, {
                empresa,
                sucursal: req.sucursal.id,
                canal: transaccion1.venta_canal,
                transaction,
            })
        }

        const comprobante_items = await normalizeMovementItems(
            comprobanteItemsInput,
            empresa,
            transaction,
            { sucursal: req.sucursal.id, requireAvailable: true },
        )

        // --- GUARDA DE DESCUENTOS --- //
        const descuentosCheck = validarDescuentosItems(comprobante_items)
        if (descuentosCheck.error) {
            await transaction.rollback()
            res.json({ code: 1, msg: descuentosCheck.error })
            return
        }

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
            res.json({ code: 1, msg: 'La caja no está aperturada, no puede generar comprobantes' })
            return
        }
        const caja_apertura = caja_aperturas[0]

        // --- VENTA DIRECTA (POS) --- //
        if (transaccion1.venta_canal == '4') {
            const sendT = {
                tipo: transaccion1.tipo,
                fecha: fecha_emision,
                socio,

                pago_condicion,
                monto,

                // observacion,
                estado: 2,

                venta_codigo: transaccion1.venta_codigo,
                venta_canal: transaccion1.venta_canal,
                venta_facturado: pago_condicion == 1 ? true : false,
                venta_entregado: true,

                caja_apertura: caja_apertura.id,
                sucursal: req.sucursal.id,
                empresa,
                createdBy: colaborador,
            }

            const newTransaccion = await TransaccionRepository.create(sendT, transaction)
            transaccion = newTransaccion.id

            const itemsT = []
            for (const a of comprobante_items) {
                const randomId = randomUUID()
                a.id = randomId
                a.id1 = randomId

                const send = {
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
                    venta_entregado: a.cantidad,

                    transaccion,
                    sucursal: req.sucursal.id,
                    empresa,
                    createdBy: colaborador,
                }

                itemsT.push(send)
            }

            await TransaccionItemRepository.createBulk(itemsT, transaction)
        }

        // --- CORRELATIVO COMPROBANTE --- //
        const comprobante_tipo = await lockComprobanteTipo(doc_tipo, empresa, transaction)

        if (comprobante_tipo == null) {
            await transaction.rollback()
            res.json({ code: 1, msg: 'No existe el tipo de comprobante' })
            return
        }

        if (comprobante_tipo.correlativo == null) {
            await transaction.rollback()
            res.json({ code: 1, msg: 'El tipo de comprobante aún no está configurado' })
            return
        }
        const correlativo = Number(comprobante_tipo.correlativo)

        if (!Number.isSafeInteger(correlativo) || correlativo < 0) {
            await transaction.rollback()
            res.json({ code: 1, msg: 'El correlativo del comprobante no es válido' })
            return
        }

        // --- CLIENTE DATOS --- //
        let cliente = {}
        if (socio == req.empresa.clientes_varios.id) {
            cliente = { ...req.empresa.clientes_varios }
        } else {
            cliente = await SocioRepository.find({ id: socio }, true)
        }

        // --- CREAR --- //
        const send = {
            socio,
            pago_condicion,
            transaccion,
            caja_apertura: caja_apertura.id,
            estado,

            empresa_datos: {
                ruc: req.empresa.ruc,
                razon_social: req.empresa.razon_social,
                nombre_comercial: req.empresa.nombre_comercial,
                telefono: req.empresa.telefono,
                domicilio_fiscal: req.empresa.domicilio_fiscal,
                ubigeo: req.empresa.ubigeo,
                distrito: req.empresa.distrito,
                provincia: req.empresa.provincia,
                departamento: req.empresa.departamento,
                anexo: '0000',
            },

            cliente_datos: {
                razon_social_nombres: cliente.nombres,
                doc_numero: cliente.doc_numero,
                doc_tipo: cliente.doc_tipo,
                telefono: cliente.telefono,
                direccion: cliente.direccion,
            },

            doc_tipo,
            serie: comprobante_tipo.serie,
            numero: correlativo,
            fecha_emision,
            hora_emision: dayjs().format('HH:mm:ss'),
            fecha_vencimiento: null,
            tipo_operacion_sunat: '0101',
            moneda: 'PEN',

            // sub_total_ventas,
            // anticipos,
            // descuentos,
            // valor_venta,
            // isc,
            // igv,
            // icbper,
            // otros_cargos,
            // otros_tributos,

            gravado,
            exonerado,
            inafecto,
            gratuito,
            descuentos,
            igv,
            isc,
            icbper,

            monto,
            nota,
            mifact: {},

            sucursal: req.sucursal.id,
            empresa,
            createdBy: colaborador,
        }

        const nuevo = await ComprobanteRepository.create(send, transaction)

        // --- GUARDAR ITEMS --- //
        const items = []
        let i = 1
        for (const a of comprobante_items) {
            items.push({
                articulo: a.articulo,
                articulo_variant: a.articulo_variant,
                descripcion: a.nombre,
                codigo: `P00${i}`,
                codigo_sunat: null,
                unidad: a.unidad,
                cantidad: a.cantidad,

                pu: a.pu,
                descuento_tipo: a.descuento_tipo,
                descuento_valor: a.descuento_valor,
                cortesia: a.cortesia == true,

                igv_afectacion: a.igv_afectacion,
                igv_porcentaje: a.igv_porcentaje,
                isc_porcentaje: a.isc_porcentaje,
                isc_monto_fijo_uni: a.isc_monto_fijo_uni,
                has_bolsa_tax: a.has_bolsa_tax,

                // --- mifact --- //
                // PRC_VTA_UNIT_ITEM: a.PRC_VTA_UNIT_ITEM,
                // VAL_UNIT_ITEM: a.VAL_UNIT_ITEM,
                // VAL_VTA_ITEM: a.VAL_VTA_ITEM,
                // MNT_BRUTO: a.MNT_BRUTO,
                // MNT_PV_ITEM: a.MNT_PV_ITEM,

                // COD_TIP_PRC_VTA: a.COD_TIP_PRC_VTA,
                // COD_TRIB_IGV_ITEM: a.COD_TRIB_IGV_ITEM,
                // POR_IGV_ITEM: a.POR_IGV_ITEM,
                // MNT_IGV_ITEM: a.MNT_IGV_ITEM,

                // MNT_DSCTO_ITEM: a.MNT_DSCTO_ITEM,
                // COD_TIP_SIST_ISC: a.COD_TIP_SIST_ISC,
                // MNT_ISC_ITEM: a.MNT_ISC_ITEM,
                // POR_ISC_ITEM: a.POR_ISC_ITEM,
                // IMPUESTO_BOLSAS_UNIT: a.IMPUESTO_BOLSAS_UNIT,

                comprobante: nuevo.id,
                sucursal: req.sucursal.id,
                empresa,
                createdBy: colaborador,
            })

            i++
        }
        send.items = items
        await ComprobanteItemRepository.createBulk(items, transaction)

        // --- CREAR MIFACT --- //
        let res_mifact
        if (false) {
            // if (doc_tipo.includes('01') || doc_tipo.includes('03')) {
            res_mifact = await sendDoc(send)
            if (res_mifact.errors && res_mifact.errors != '') {
                await transaction.rollback()
                res.json({
                    code: 1,
                    msg: 'Problemas al emitir comprobante, verifique datos',
                    data: res_mifact,
                })
                return
            }

            // --- ACTUALIZAR RESPUESTA SUNAT --- //
            await ComprobanteRepository.update(
                { id: nuevo.id },
                {
                    hash: res_mifact.codigo_hash,
                    estado: res_mifact.sunat_responsecode == 0 ? 3 : 2,
                    sunat_respuesta_codigo: res_mifact.sunat_responsecode,
                    sunat_respuesta_nota: res_mifact.sunat_note,
                    sunat_respuesta_descripcion: res_mifact.sunat_description,
                },
                transaction,
            )
        } else {
            await ComprobanteRepository.update(
                { id: nuevo.id },
                {
                    estado: 3,
                },
                transaction,
            )
        }

        // --- ACTUALIZAR CORRELATIVO --- //
        await comprobante_tipo.update(
            { correlativo: correlativo + 1, updatedBy: colaborador },
            { transaction },
        )

        // --- GUARDAR KARDEX --- //
        const kardexItems = []
        const recetaVariantIds = []
        for (const a of comprobante_items) {
            if (a.is_combo == true) {
                for (const b of a.combo_articulos) {
                    if (b.articulo1.has_receta) {
                        recetaVariantIds.push(b.articulo_variant || b.articulo)
                    }
                }
            } else {
                if (a.has_receta == true) {
                    recetaVariantIds.push(a.articulo_variant || a.articulo)
                }
            }
        }
        const recetas = await RecetaInsumoRepository.model.findAll({
            where: {
                articulo_principal_variant: [...new Set(recetaVariantIds)],
                empresa,
            },
            attributes: ['articulo_principal_variant', 'articulo', 'articulo_variant', 'cantidad'],
            order: [['orden', 'ASC']],
            transaction,
        })
        const recetasMap = new Map()
        for (const model of recetas) {
            const receta = model.toJSON()
            if (!recetasMap.has(receta.articulo_principal_variant)) {
                recetasMap.set(receta.articulo_principal_variant, [])
            }
            recetasMap.get(receta.articulo_principal_variant).push(receta)
        }

        for (const a of comprobante_items) {
            if (a.is_combo == true) {
                for (const b of a.combo_articulos) {
                    if (b.articulo1.has_receta) {
                        const receta = recetasMap.get(b.articulo_variant || b.articulo) || []
                        for (const c of receta) {
                            kardexItems.push({
                                tipo: 2,
                                fecha: fecha_emision,

                                articulo: c.articulo,
                                articulo_variant: c.articulo_variant || c.articulo,
                                cantidad: c.cantidad * b.cantidad * a.cantidad,

                                transaccion,
                                transaccion_item: a.id1,
                                comprobante: nuevo.id,

                                sucursal: req.sucursal.id,
                                empresa,
                                createdBy: colaborador,
                            })
                        }
                    } else {
                        kardexItems.push({
                            tipo: 2,
                            fecha: fecha_emision,

                            articulo: b.articulo,
                            articulo_variant: b.articulo_variant || b.articulo,
                            cantidad: b.cantidad * a.cantidad,

                            transaccion,
                            transaccion_item: a.id1,
                            comprobante: nuevo.id,

                            sucursal: req.sucursal.id,
                            empresa,
                            createdBy: colaborador,
                        })
                    }
                }
            } else {
                if (a.has_receta == true) {
                    const receta = recetasMap.get(a.articulo_variant || a.articulo) || []
                    for (const b of receta) {
                        kardexItems.push({
                            tipo: 2,
                            fecha: fecha_emision,

                            articulo: b.articulo,
                            articulo_variant: b.articulo_variant || b.articulo,
                            cantidad: b.cantidad * a.cantidad,

                            transaccion,
                            transaccion_item: a.id1,
                            comprobante: nuevo.id,

                            sucursal: req.sucursal.id,
                            empresa,
                            createdBy: colaborador,
                        })
                    }
                } else {
                    kardexItems.push({
                        tipo: 2,
                        fecha: fecha_emision,

                        articulo: a.articulo,
                        articulo_variant: a.articulo_variant,
                        cantidad: a.cantidad,

                        transaccion,
                        transaccion_item: a.id1,
                        comprobante: nuevo.id,

                        sucursal: req.sucursal.id,
                        empresa,
                        createdBy: colaborador,
                    })
                }
            }
        }
        const normalizedKardexItems = await normalizeMovementItems(
            kardexItems,
            empresa,
            transaction,
            { sucursal: req.sucursal.id, requireAvailable: true },
        )
        await KardexRepository.createBulk(normalizedKardexItems, transaction)

        // --- ACTUALIZAR PEDIDO ITEMS --- //
        if (transaccion1.venta_canal != '4') {
            const acumulado = {}

            for (const a of comprobante_items) {
                acumulado[a.id1] = (acumulado[a.id1] || 0) + Number(a.cantidad)
            }

            const cases = Object.entries(acumulado)
                .map(([id, cant]) => `WHEN '${id}' THEN ${cant}`)
                .join(' ')

            const ids = Object.keys(acumulado)
                .map((id) => `'${id}'`)
                .join(',')

            await sequelize.query(
                `
                    UPDATE transaccion_items
                    SET venta_entregado = COALESCE(venta_entregado, 0) + CASE id
                        ${cases}
                        ELSE 0
                    END
                    WHERE id IN (${ids})
                        AND transaccion = '${transaccion}'
                `,
                { transaction },
            )
        }

        // --- GUARDAR PAGOS --- //
        if (pago_condicion == 1) {
            const pagoItems = pago_metodos
                .filter((a) => a.monto > 0)
                .map((a) => ({
                    fecha: fecha_emision,
                    tipo: 1,
                    operacion: 1,
                    detalle: null,

                    pago_metodo: a.id,
                    monto: a.monto,

                    comprobante: nuevo.id,
                    caja_apertura: caja_apertura.id,

                    sucursal: req.sucursal.id,
                    empresa,
                    createdBy: colaborador,
                }))
            await DineroMovimientoRepository.createBulk(pagoItems, transaction)
        }

        await transaction.commit()

        // --- ACTUALIZAR PEDIDO SI SE ENTREGÓ TODO --- //
        if (transaccion1.venta_canal != '4') {
            const qry2 = {
                cols: ['venta_entregado', 'cantidad'],
                fltr: { transaccion: { op: 'Es', val: transaccion } },
            }
            const pedido_items = await TransaccionItemRepository.find(qry2, true)

            const is_pendiente = pedido_items.some((a) => a.venta_entregado < a.cantidad)
            if (is_pendiente == false) {
                const send = { venta_facturado: true }

                // --- Si es mesa --- //
                if (transaccion1.venta_canal == 1) {
                    send.venta_entregado = true
                    send.estado = 2
                }

                await TransaccionRepository.update({ id: transaccion }, send)
            }
        }

        // --- DEVOLVER --- //
        const data = await getComprobante(nuevo.id)
        const data_transaccion = await loadOneTransaccion(transaccion)
        if (data_transaccion && ['1', '2', '3'].includes(String(data_transaccion.venta_canal))) {
            emitToSucursal(req.sucursal.id, 'vEmitirComprobante:grabar', data_transaccion)
        }

        res.json({ code: 0, data, facturacion: res_mifact, data_transaccion })
    } catch (error) {
        if (!transaction.finished) await transaction.rollback()

        if (error.code === 'PRECIO_INVALIDO') {
            return res.json({ code: 1, msg: error.message })
        }

        res.status(500).json({ code: -1, msg: error.message, error })
    }
}

const getPdf = async (req, res) => {
    try {
        const { empresa } = req.user
        const { id } = req.params

        const data = await getComprobante(id)
        const buffer = await makePdf(data, req.empresa)

        res.setHeader('Content-Type', 'application/pdf')
        res.setHeader('Content-Disposition', `inline; filename=${data.serie}-${data.numero}.pdf`)
        res.send(buffer)
    } catch (error) {
        res.status(500).json({ code: -1, msg: error.message, error })
    }
}

const sendMail = async (req, res) => {
    try {
        const { id, email_to_send } = req.body

        const data = await getComprobante(id)
        const buffer = await makePdf(data, req.empresa)
        const comprobante_numero = `${data.serie}-${data.numero}`
        const empresa_nombre = data.empresa_datos.razon_social
        const html = comprobanteHtml(comprobante_numero, empresa_nombre)

        const resend = new Resend(config.resendApiKey)
        const result = await resend.emails.send({
            from: `${config.mailFromName} <${config.mailFromAddress}>`,
            to: email_to_send,
            subject: `Comprobante de pago ${comprobante_numero}`,
            html,
            attachments: [
                {
                    filename: `${comprobante_numero}.pdf`,
                    content: buffer.toString('base64'),
                    encoding: 'base64',
                },
            ],
        })

        if (result.error) {
            console.error('Error al enviar email:', result.error)
            return res
                .status(500)
                .json({ code: 1, msg: 'No se pudo enviar el correo', error: result.error })
        } else {
            res.json({ code: 0 })
        }
    } catch (error) {
        res.status(500).json({ code: -1, msg: error.message, error })
    }
}

const sendWhatsapp = async (req, res) => {
    try {
        const { id, phone_to_send } = req.body
        const phone_digits = String(phone_to_send || '').replace(/\D/g, '')
        const phone =
            phone_digits.length == 11 && phone_digits.startsWith('51')
                ? phone_digits.slice(2)
                : phone_digits

        if (!/^9\d{8}$/.test(phone)) {
            return res.status(400).json({ code: 1, msg: 'Ingrese un nro celular válido' })
        }

        if (!config.whatsappApiKey) {
            throw new Error('WHATSAPP_API_KEY no configurado')
        }

        const data = await getComprobante(id)
        const comprobante_numero = `${data.serie}-${data.numero}`
        const empresa_nombre = req.empresa.nombre_comercial || req.empresa.razon_social
        const buffer = await makePdf(data, req.empresa)
        const media = buffer.toString('base64')
        const caption = `Estimado cliente,

Enviamos el comprobante de pago *${comprobante_numero}* correspondiente a su reciente consumo en *${empresa_nombre}*.

Agradecemos mucho su preferencia. Esperamos haber sido parte de un buen momento 😊.

\`\`\`${config.whatsappMessageSignature}\`\`\``

        const file_name = `${comprobante_numero}.pdf`

        // const response = await axios.post(
        //     `${config.whatsappApiUrl}/send/media`,
        //     {
        //         number: `51${phone}`,
        //         type: 'document',
        //         filename: file_name,
        //         caption,
        //         url: `${config.publicApiUrl}/api/public/comprobantes/${id}/pdf`,
        //     },
        //     {
        //         headers: {
        //             apikey: config.whatsappApiKey,
        //         },
        //     },
        // )

        // if (response.data.message == 'success') {
        //     res.json({ code: 0 })
        // } else {
        //     res.json({ code: 1, msg: response.data.message })
        // }

        const response = await axios.post(
            `${config.whatsappApiUrl}/message/sendMedia/itd-wa`,
            {
                number: `51${phone}`,
                mediatype: 'document',
                mimetype: 'application/pdf',
                fileName: file_name,
                caption,
                media,
            },
            {
                headers: {
                    apikey: config.whatsappApiKey,
                    'Content-Type': 'application/json',
                },
            },
        )

        res.json({ code: 0 })
    } catch (error) {
        res.status(500).json({ code: -1, msg: error.message, error })
    }
}

const actualizarPago = async (req, res) => {
    const transaction = await sequelize.transaction()

    try {
        const { colaborador, empresa } = req.user
        const { id } = req.params
        const { fecha_emision, caja_apertura, pago_metodos, modal_mode } = req.body

        let caja_apertura1
        if (modal_mode == 1) {
            // --- VERIFY SI CAJA ESTÁ APERTURADA --- //
            const qry = {
                fltr: { estado: { op: 'Es', val: '1' }, empresa: { op: 'Es', val: empresa } },
            }
            const caja_apertura = await CajaAperturaRepository.find(qry, true)

            if (caja_apertura.length == 0) {
                await transaction.rollback()
                res.json({
                    code: 1,
                    msg: 'La caja no está aperturada, no puede generar comprobantes',
                })
                return
            }

            caja_apertura1 = caja_apertura[0]
        }

        if (modal_mode == 2) {
            // --- ELIMINAR PAGOS ANTERIORES --- //
            await DineroMovimientoRepository.delete({ comprobante: id }, transaction)
        }

        // --- GUARDAR PAGOS --- //
        const pagoItems = pago_metodos
            .filter((a) => a.monto > 0)
            .map((a) => ({
                fecha: modal_mode == 1 ? caja_apertura1.fecha_apertura : fecha_emision,
                tipo: 1,
                operacion: 1,
                detalle: null,

                pago_metodo: a.id,
                monto: a.monto,

                comprobante: id,
                caja_apertura: modal_mode == 1 ? caja_apertura1.id : caja_apertura,

                sucursal: req.sucursal.id,
                empresa,
                createdBy: colaborador,
            }))
        await DineroMovimientoRepository.createBulk(pagoItems, transaction)

        await transaction.commit()

        res.json({ code: 0 })
    } catch (error) {
        await transaction.rollback()

        res.status(500).json({ code: -1, msg: error.message, error })
    }
}

const anular = async (req, res) => {
    const transaction = await sequelize.transaction()

    try {
        const { colaborador, empresa } = req.user
        const { id } = req.params
        const { item, anulado_motivo } = req.body
        const comprobanteActual = await ComprobanteRepository.model.findOne({
            where: { id, empresa },
            attributes: ['id', 'estado', 'sucursal'],
            transaction,
        })
        if (!comprobanteActual) {
            await transaction.rollback()
            return res.status(404).json({ code: 1, msg: 'Comprobante no encontrado' })
        }

        // --- ANULAR MIFACT --- //
        let res_mifact
        if (false) {
            // if (doc_tipo.includes('01') || doc_tipo.includes('03')) {
            res_mifact = await anularDoc(item)
            if (res_mifact.errors && res_mifact.errors != '') {
                await transaction.rollback()
                res.json({ code: 1, msg: 'No se pudo anular el comprobante', data: res_mifact })
                return
            }
        }

        // --- ANULAR --- //
        await ComprobanteRepository.update(
            { id, empresa },
            {
                estado: 0,
                anulado_motivo,
                updatedBy: colaborador,
            },
            transaction,
        )

        // --- ANULAR PAGOS --- //
        await DineroMovimientoRepository.update(
            { comprobante: id },
            {
                estado: 0,
                updatedBy: colaborador,
            },
            transaction,
        )

        if (comprobanteActual.estado != 0) {
            await KardexRepository.delete({ comprobante: id, empresa }, transaction)
        }

        await transaction.commit()

        res.json({ code: 0, data: res_mifact })
    } catch (error) {
        await transaction.rollback()

        res.status(500).json({ code: -1, msg: error.message, error })
    }
}

const canjear = async (req, res) => {
    const transaction = await sequelize.transaction()

    try {
        const { colaborador, empresa } = req.user
        const { id } = req.params
        const { fecha_emision, doc_tipo, doc_tipo_nuevo, socio } = req.body

        const qry = {
            fltr: { id: { op: 'Es', val: id } },
            cols: { exclude: [] },
            incl: ['comprobante_items'],
            iccl: {
                comprobante_items: {
                    cols: { exclude: [] },
                },
            },
        }

        const comprobantes = await ComprobanteRepository.find(qry, true)
        const comprobante = comprobantes[0]

        // --- GUARDA DE DESCUENTOS --- //
        const descuentosCheck = validarDescuentosItems(comprobante.comprobante_items || [])
        if (descuentosCheck.error) {
            await transaction.rollback()
            res.json({ code: 1, msg: descuentosCheck.error })
            return
        }

        // --- ANULAR MIFACT --- //
        let res1_mifact
        if (false) {
            // if (doc_tipo.includes('01') || doc_tipo.includes('03')) {
            res1_mifact = await anularDoc(comprobante)
            if (res1_mifact.errors && res1_mifact.errors != '') {
                await transaction.rollback()
                res.json({ code: 1, msg: 'No se pudo anular el comprobante', data: res1_mifact })
                return
            }
        }

        // --- CREAR NUEVO COMPROBANTE --- //
        const cliente = await SocioRepository.find({ id: socio }, true)
        const comprobante_tipo = await lockComprobanteTipo(doc_tipo_nuevo, empresa, transaction)

        if (comprobante_tipo == null) {
            await transaction.rollback()
            res.json({ code: 1, msg: 'No existe el tipo de comprobante de destino' })
            return
        }

        if (comprobante_tipo.correlativo == null) {
            await transaction.rollback()
            res.json({ code: 1, msg: 'El tipo de comprobante de destino no está configurado' })
            return
        }
        const correlativo = Number(comprobante_tipo.correlativo)

        if (!Number.isSafeInteger(correlativo) || correlativo < 0) {
            await transaction.rollback()
            res.json({ code: 1, msg: 'El correlativo del comprobante de destino no es válido' })
            return
        }

        const send = {
            socio,
            pago_condicion: comprobante.pago_condicion,
            transaccion: comprobante.transaccion,
            caja_apertura: comprobante.caja_apertura,
            estado: 1,

            empresa_datos: comprobante.empresa_datos,

            cliente_datos: {
                razon_social_nombres: cliente.nombres,
                doc_numero: cliente.doc_numero,
                doc_tipo: cliente.doc_tipo,
                direccion: cliente.direccion,
            },

            doc_tipo: doc_tipo_nuevo,
            serie: comprobante_tipo.serie,
            numero: correlativo,
            fecha_emision,
            hora_emision: dayjs().format('HH:mm:ss'),
            fecha_vencimiento: null,
            tipo_operacion_sunat: '0101',
            moneda: comprobante.moneda,

            gravado: comprobante.gravado,
            exonerado: comprobante.exonerado,
            inafecto: comprobante.inafecto,
            gratuito: comprobante.gratuito,
            descuentos: comprobante.descuentos,
            igv: comprobante.igv,
            isc: comprobante.isc,
            icbper: comprobante.icbper,

            monto: comprobante.monto,
            nota: comprobante.nota,
            mifact: {},

            sucursal: comprobante.sucursal,
            empresa,
            createdBy: colaborador,
        }
        const nuevo = await ComprobanteRepository.create(send, transaction)

        // --- GUARDAR ITEMS --- //
        const items = []
        for (const a of comprobante.comprobante_items) {
            items.push({
                articulo: a.articulo,
                articulo_variant: a.articulo_variant,
                descripcion: a.descripcion,
                codigo: a.codigo,
                codigo_sunat: a.codigo_sunat,
                unidad: a.unidad,
                cantidad: a.cantidad,

                pu: a.pu,
                descuento_tipo: a.descuento_tipo,
                descuento_valor: a.descuento_valor,
                cortesia: a.cortesia == true,

                igv_afectacion: a.igv_afectacion,
                igv_porcentaje: a.igv_porcentaje,
                isc_porcentaje: a.isc_porcentaje,
                isc_monto_fijo_uni: a.isc_monto_fijo_uni,
                has_bolsa_tax: a.has_bolsa_tax,

                // --- mifact --- //
                // PRC_VTA_UNIT_ITEM: a.PRC_VTA_UNIT_ITEM,
                // VAL_UNIT_ITEM: a.VAL_UNIT_ITEM,
                // VAL_VTA_ITEM: a.VAL_VTA_ITEM,
                // MNT_BRUTO: a.MNT_BRUTO,
                // MNT_PV_ITEM: a.MNT_PV_ITEM,

                // COD_TIP_PRC_VTA: a.COD_TIP_PRC_VTA,
                // COD_TRIB_IGV_ITEM: a.COD_TRIB_IGV_ITEM,
                // POR_IGV_ITEM: a.POR_IGV_ITEM,
                // MNT_IGV_ITEM: a.MNT_IGV_ITEM,

                // MNT_DSCTO_ITEM: a.MNT_DSCTO_ITEM,
                // COD_TIP_SIST_ISC: a.COD_TIP_SIST_ISC,
                // MNT_ISC_ITEM: a.MNT_ISC_ITEM,
                // POR_ISC_ITEM: a.POR_ISC_ITEM,
                // IMPUESTO_BOLSAS_UNIT: a.IMPUESTO_BOLSAS_UNIT,

                comprobante: nuevo.id,
                sucursal: a.sucursal,
                empresa,
                createdBy: colaborador,
            })
        }
        send.items = items
        await ComprobanteItemRepository.createBulk(items, transaction)

        // --- CREAR MIFACT --- //
        let res_mifact
        if (false) {
            // if (doc_tipo.includes('01') || doc_tipo.includes('03')) {
            res_mifact = await sendDoc(send)
            if (res_mifact.errors && res_mifact.errors != '') {
                await transaction.rollback()
                res.json({
                    code: 1,
                    msg: 'Problemas al emitir comprobante, verifique datos',
                    data: res_mifact,
                })
                return
            }

            // --- ACTUALIZAR RESPUESTA SUNAT --- //
            await ComprobanteRepository.update(
                { id: nuevo.id },
                {
                    hash: res_mifact.codigo_hash,
                    estado: res_mifact.sunat_responsecode == 0 ? 3 : 2,
                    sunat_respuesta_codigo: res_mifact.sunat_responsecode,
                    sunat_respuesta_nota: res_mifact.sunat_note,
                    sunat_respuesta_descripcion: res_mifact.sunat_description,
                },
                transaction,
            )
        } else {
            await ComprobanteRepository.update({ id: nuevo.id }, { estado: 3 }, transaction)
        }

        // --- ACTUALIZAR CORRELATIVO --- //
        await comprobante_tipo.update(
            { correlativo: correlativo + 1, updatedBy: colaborador },
            { transaction },
        )

        // --- ACTUALIZAR ESTADO CANJEADO --- //
        await ComprobanteRepository.update(
            { id },
            {
                estado: 4,
                canjeado_por: nuevo.id,
                updatedBy: colaborador,
            },
            transaction,
        )

        // --- ACTUALIZAR PAGOS --- //
        await DineroMovimientoRepository.update(
            { comprobante: id },
            {
                comprobante: nuevo.id,
                updatedBy: colaborador,
            },
            transaction,
        )

        await transaction.commit()

        res.json({ code: 0, new: res_mifact, past: res1_mifact })
    } catch (error) {
        await transaction.rollback()

        res.status(500).json({ code: -1, msg: error.message, error })
    }
}

const resumen = async (req, res) => {
    try {
        const { empresa } = req.user
        const qry = req.query.qry ? JSON.parse(req.query.qry) : null

        const qry1 = {
            cols: [
                'id',
                'fecha_emision',
                'doc_tipo',
                'serie',
                'numero',
                'serie_correlativo',
                'monto',
                'pago_condicion',
                'estado',
            ],
            ordr: [['createdAt', 'ASC']],
            incl: ['doc_tipo1', 'comprobante_items', 'transaccion1', 'dinero_movimientos'],
            iccl: {
                componente_items: {
                    cols: [
                        'id',
                        'articulo',
                        'descripcion',
                        'pu',
                        'descuento_tipo',
                        'descuento_valor',
                        'cortesia',
                        'cantidad',
                    ],
                },
                transaccion1: {
                    cols: ['venta_canal'],
                },
                dinero_movimientos: {
                    incl: ['pago_metodo1'],
                },
            },
            fltr: { empresa: { op: 'Es', val: empresa } },
        }

        if (qry) Object.assign(qry1.fltr, qry.fltr)

        const comprobantes = await ComprobanteRepository.find(qry1, true)
        const venta_canalesMap = arrayMap('venta_canales')

        const dashboard_items = comprobantes.map((a) => ({
            id: a.id,
            mes: dayjs(a.fecha_emision).format('YYYY-MMM'),
            mes_orden: dayjs(a.fecha_emision).format('YYYY-MM'),
            estado: a.estado,
            monto: Number(a.monto),
            doc_tipo: a.doc_tipo1.tipo,
            doc_tipo_nombre: a.doc_tipo1.tipo1.nombre,
            transaccion: a.transaccion1.id,
            venta_canal: a.transaccion1.venta_canal,
            venta_canal_nombre: venta_canalesMap[a.transaccion1.venta_canal].nombre,
            pago_metodos: a.dinero_movimientos.map((b) => ({
                id: b.pago_metodo,
                nombre: b.pago_metodo1.nombre,
                color: b.pago_metodo1.color,
                monto: Number(b.monto),
            })),
            productos: a.comprobante_items.map((b) => {
                const prd = calcularUno({
                    pu: Number(b.pu),
                    descuento_tipo: b.descuento_tipo,
                    descuento_valor: b.descuento_valor,
                    cantidad: Number(b.cantidad),
                })

                return {
                    id: b.articulo,
                    nombre: b.descripcion,
                    cantidad: Number(b.cantidad),
                    monto: Number(prd.total),
                    descuento: prd.descuento,
                    cortesia: b.cortesia == true,
                }
            }),
        }))

        res.json({ code: 0, data: { dashboard_items } })
        return
    } catch (error) {
        res.status(500).json({ code: -1, msg: error.message, error })
    }
}

// --- Helpers --- //
async function getComprobante(id) {
    const qry = {
        id,
        incl: ['doc_tipo1', 'comprobante_items', 'dinero_movimientos'],
        iccl: {
            dinero_movimientos: {
                incl: ['pago_metodo1'],
            },
            comprobante_items: {
                cols: { exclude: [] },
            },
        },
    }
    const data = await ComprobanteRepository.find(qry, true)

    if (!data) return null

    const qry1 = {
        id: data.transaccion,
        cols: ['venta_canal', 'venta_mesa', 'venta_socio_datos'],
        incl: ['venta_mesa1'],
        iccl: {
            venta_mesa1: {
                incl: ['salon1'],
            },
        },
    }
    data.transaccion1 = await TransaccionRepository.find(qry1, true)

    if (data) {
        const documentos_identidadMap = arrayMap('documentos_identidad')
        const pago_condicionesMap = arrayMap('pago_condiciones')
        const venta_canalesMap = arrayMap('venta_canales')
        const comprobante_estadosMap = arrayMap('comprobante_estados')

        data.estado1 = comprobante_estadosMap[data.estado]
        data.cliente_datos.doc_tipo1 = documentos_identidadMap[data.cliente_datos.doc_tipo]
        data.pago_condicion1 = pago_condicionesMap[data.pago_condicion]
        data.venta_canal1 = venta_canalesMap[data.transaccion1.venta_canal]

        if (data.transaccion1.venta_canal == 1 && data.transaccion1.venta_mesa1) {
            data.atencion = `${data.transaccion1.venta_mesa1.salon1.nombre} - ${data.transaccion1.venta_mesa1.nombre}`
        } else {
            data.atencion = data.venta_canal1.nombre
        }

        data.total_letras = numeroATexto(data.monto)
        data.qr_string = `${data.empresa_datos.ruc}|${data.doc_tipo1.tipo}|${data.serie}|${data.numero}|${data.igv}|${data.monto}|${data.fecha_emision}|${data.cliente_datos.doc_tipo}|${data.cliente_datos.doc_numero}`

        data.moneda1 = {
            plural: 'SOLES',
            singular: 'SOL',
        }
    }

    return data
}

async function getImageBase64(url) {
    if (!url) return null

    try {
        const response = await fetch(url)
        if (!response.ok) throw new Error(`HTTP ${response.status}`)

        let buffer = Buffer.from(await response.arrayBuffer())
        let contentType = null

        // pdfmake solo admite PNG y JPEG en la propiedad `image`. No se confía
        // en el Content-Type porque un storage/CDN puede devolver HTML o WebP.
        if (
            buffer.length >= 8 &&
            buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        ) {
            contentType = 'image/png'
        } else if (
            buffer.length >= 3 &&
            buffer[0] === 0xff &&
            buffer[1] === 0xd8 &&
            buffer[2] === 0xff
        ) {
            contentType = 'image/jpeg'
            buffer = removeEmptyJpegMetadataSegments(buffer)
        }

        if (!contentType) throw new Error('formato no compatible o contenido inválido')

        return `data:${contentType};base64,${buffer.toString('base64')}`
    } catch (error) {
        console.warn(`No se incluirá el logo en el PDF: ${error.message}`)
        return null
    }
}

function removeEmptyJpegMetadataSegments(buffer) {
    const chunks = [buffer.subarray(0, 2)]
    let offset = 2
    let chunkStart = offset

    while (offset + 3 < buffer.length && buffer[offset] === 0xff) {
        const marker = buffer[offset + 1]

        // SOS marca el inicio de los datos comprimidos; desde aquí se conserva
        // el archivo sin intentar interpretar bytes que pueden parecer marcadores.
        if (marker === 0xda || marker === 0xd9) break

        const segmentLength = buffer.readUInt16BE(offset + 2)
        if (segmentLength < 2 || offset + 2 + segmentLength > buffer.length) break

        const isMetadata = (marker >= 0xe0 && marker <= 0xef) || marker === 0xfe
        if (isMetadata && segmentLength === 2) {
            chunks.push(buffer.subarray(chunkStart, offset))
            chunkStart = offset + 4
        }

        offset += 2 + segmentLength
    }

    if (chunkStart === 2) return buffer

    chunks.push(buffer.subarray(chunkStart))
    return Buffer.concat(chunks)
}

async function makePdf(doc, empresa) {
    // --- LOGO --- //
    const logoBase64 = await getImageBase64(empresa?.foto?.url)

    // --- TABLE ITEMS --- //
    const dataRows = doc.comprobante_items.map((p) => [
        { text: p.descripcion, style: 'tableItem', noWrap: false }, // permite saltos de línea
        { text: p.cantidad, style: 'tableItem', alignment: 'right' },
        { text: p.pu, style: 'tableItem', alignment: 'right' },
        {
            text: (p.cantidad * p.pu).toFixed(2),
            style: 'tableItem',
            alignment: 'right',
        },
    ])

    // --- TIPO DE ATENCIÓN --- //
    if (doc.transaccion1.venta_canal == 1 && doc.transaccion1.venta_mesa1) {
        doc.atencion = `${doc.transaccion1.venta_mesa1.salon1.nombre} - ${doc.transaccion1.venta_mesa1.nombre}`
    } else {
        doc.atencion = doc.venta_canal1.nombre
    }

    // --- PAGOS --- //
    const totalPagado = doc.dinero_movimientos.reduce((acc, p) => acc + Number(p.monto), 0)
    doc.vuelto = totalPagado - Number(doc.monto)
    const pagosStack =
        doc.dinero_movimientos.length > 0
            ? {
                  stack: [
                      ...doc.dinero_movimientos.map((p) => ({
                          text: `${p.pago_metodo1.nombre}: ${p.monto}`,
                          style: 'datosExtra',
                      })),
                      { text: `VUELTO: ${doc.vuelto.toFixed(2)}`, style: 'datosExtra' },
                  ],
              }
            : null

    // --- PARA DELIVERY --- //
    const deliveryStack =
        doc.transaccion1.venta_tipo == 3
            ? {
                  stack: [
                      {
                          text: `TELEFONO: ${doc.transaccion1.venta_socio_datos.telefono || ''}`,
                          style: 'datosExtra',
                      },
                      {
                          text: `DIRECCIÓN: ${doc.transaccion1.venta_socio_datos.direccion || ''}`,
                          style: 'datosExtra',
                      },
                  ],
              }
            : null

    // --- QR --- //
    // "20100100100|01|F009|00000001|180.00|1180.00|2025-09-20|6|20601847834|IZVMmltTcKneNX1RyLO0zjlSqrk="
    const qrStack =
        doc.doc_tipo1.tipo == 'NV'
            ? null
            : {
                  qr: doc.qr_string,
                  fit: 115,
                  alignment: 'center',
                  margin: [0, 10, 0, 10],
              }

    // --- SUNAT --- //
    let sunatStack = null
    if (doc.doc_tipo1.tipo == '01') {
        sunatStack = {
            stack: [
                {
                    text: `Representacion impresa de la`,
                    style: 'empresa_style',
                },
                {
                    text: `FACTURA ELECTRÓNICA`,
                    style: 'empresa_style',
                },
                // {
                //     text: `${doc.hash}`,
                //     style: 'empresa_style',
                // },
            ],
        }
    } else if (doc.doc_tipo1.tipo == '03') {
        sunatStack = {
            stack: [
                {
                    text: `Representacion impresa de la`,
                    style: 'empresa_style',
                },
                {
                    text: `BOLETA DE VENTA ELECTRÓNICA`,
                    style: 'empresa_style',
                },
                // {
                //     text: `${doc.hash}`,
                //     style: 'empresa_style',
                // },
            ],
        }
    }

    // --- DEFINICIÓN DEL PDF --- //
    const docDefinition = {
        pageSize: {
            width: 226.77,
            height: 'auto',
        },
        pageMargins: [5, 5, 5, 5],
    }

    const logoNode = logoBase64
        ? {
              image: logoBase64,
              fit: [65 * 2.83465, 45 * 2.83465],
              alignment: 'center',
              margin: [0, 0, 0, 10],
          }
        : null

    docDefinition.content = [
        // --- LOGO --- //
        logoNode,
        // --- EMPRESA --- //
        {
            stack: [
                doc.empresa_datos.razon_social,
                `RUC: ${doc.empresa_datos.ruc}`,
                doc.empresa_datos.domicilio_fiscal,
                `TEL: ${doc.empresa_datos.telefono}`,
            ],
            style: 'empresa_style',
        },
        // --- TIPO DE DOCUMENTO --- //
        {
            stack: [
                `${doc.doc_tipo1.tipo1.nombre}${doc.doc_tipo1.tipo == 'NV' ? '' : ' ELECTRÓNICA'}`,
                `${doc.serie}-${doc.numero}`,
            ],
            style: 'tipo_doc',
        },
        // --- CLIENTE --- //
        {
            stack: [
                {
                    text: `FECHA DE EMISIÓN: ${dayjs(doc.createdAt).tz().format('DD-MM-YYYY HH:mm')}`,
                    style: 'datosExtra',
                },
                { text: `ATENCIÓN: ${doc.atencion}`, style: 'datosExtra' },
                {
                    text: `CLIENTE: ${doc.cliente_datos.razon_social_nombres}`,
                    style: 'datosExtra',
                },
                {
                    text: `${doc.cliente_datos.doc_tipo == 0 ? 'DNI' : doc.cliente_datos.doc_tipo1.nombre}: ${doc.cliente_datos.doc_numero}`,
                    style: 'datosExtra',
                },
                {
                    text: `DIRECCIÓN: ${doc.cliente_datos.direccion || ''}`,
                    style: 'datosExtra',
                },
            ],
            style: 'cliente_datos',
        },
        // --- TABLA --- //
        {
            table: {
                widths: ['*', 'auto', 'auto', 'auto'], // se adapta a todo el ancho
                body: [
                    [
                        { text: 'PRODUCTO', style: 'tableHeader' },
                        { text: 'CANT.', style: 'tableHeader', alignment: 'right' },
                        { text: 'P.U.', style: 'tableHeader', alignment: 'right' },
                        { text: 'IMP.', style: 'tableHeader', alignment: 'right' },
                    ],
                    ...dataRows,
                ],
            },
            layout: {
                hLineWidth: function (i, node) {
                    if (i === 1 || i === node.table.body.length) {
                        return 1 // grosor de la línea
                    }
                    return 0 // sin líneas intermedias
                },
                vLineWidth: function () {
                    return 0 // sin líneas verticales
                },
                hLineColor: function () {
                    return '#000' // color de las líneas
                },
            },
        },
        // --- TOTALES --- //
        // {
        //     stack: [
        //         {
        //             columns: [
        //                 { text: 'Sub total ventas:', style: 'totalesLabel' },
        //                 { text: doc.sub_total_ventas, style: 'totalesValue' },
        //             ],
        //         },
        //         // {
        //         //     columns: [
        //         //         { text: 'Anticipos:', style: 'totalesLabel' },
        //         //         { text: doc.anticipos, style: 'totalesValue' },
        //         //     ],
        //         // },
        //         {
        //             columns: [
        //                 { text: 'Descuentos:', style: 'totalesLabel' },
        //                 { text: doc.descuentos, style: 'totalesValue' },
        //             ],
        //         },
        //         {
        //             columns: [
        //                 { text: 'Valor venta:', style: 'totalesLabel' },
        //                 { text: doc.valor_venta, style: 'totalesValue' },
        //             ],
        //         },
        //         // {
        //         //     columns: [
        //         //         { text: 'ISC:', style: 'totalesLabel' },
        //         //         { text: doc.isc, style: 'totalesValue' },
        //         //     ],
        //         // },
        //         {
        //             columns: [
        //                 { text: 'IGV:', style: 'totalesLabel' },
        //                 { text: doc.igv, style: 'totalesValue' },
        //             ],
        //         },
        //         // {
        //         //     columns: [
        //         //         { text: 'ICBPER:', style: 'totalesLabel' },
        //         //         { text: doc.icbper, style: 'totalesValue' },
        //         //     ],
        //         // },
        //         // {
        //         //     columns: [
        //         //         { text: 'Otros cargos:', style: 'totalesLabel' },
        //         //         { text: doc.otros_cargos, style: 'totalesValue' },
        //         //     ],
        //         // },
        //         // {
        //         //     columns: [
        //         //         { text: 'Otros tributos:', style: 'totalesLabel' },
        //         //         { text: doc.otros_tributos, style: 'totalesValue' },
        //         //     ],
        //         // },
        //         {
        //             columns: [
        //                 { text: 'IMPORTE TOTAL:', style: 'totalesLabel' },
        //                 { text: doc.monto, style: 'totalesValue' },
        //             ],
        //         },
        //     ],
        //     margin: [0, 10, 0, 10],
        // },
        {
            stack: [
                {
                    columns: [
                        { text: 'Ope. gravadas:', style: 'totalesLabel' },
                        { text: doc.gravado, style: 'totalesValue' },
                    ],
                },
                // {
                //     columns: [
                //         { text: 'Ope. exoneradas:', style: 'totalesLabel' },
                //         { text: doc.exonerado, style: 'totalesValue' },
                //     ],
                // },
                // {
                //     columns: [
                //         { text: 'Ope. inafectas:', style: 'totalesLabel' },
                //         { text: doc.inafecto, style: 'totalesValue' },
                //     ],
                // },
                {
                    columns: [
                        { text: 'Ope. gratuitas:', style: 'totalesLabel' },
                        { text: doc.gratuito, style: 'totalesValue' },
                    ],
                },
                {
                    columns: [
                        { text: 'Descuentos:', style: 'totalesLabel' },
                        { text: doc.descuentos, style: 'totalesValue' },
                    ],
                },
                {
                    columns: [
                        { text: 'IGV:', style: 'totalesLabel' },
                        { text: doc.igv, style: 'totalesValue' },
                    ],
                },
                // {
                //     columns: [
                //         { text: 'ISC:', style: 'totalesLabel' },
                //         { text: doc.isc, style: 'totalesValue' },
                //     ],
                // },
                // {
                //     columns: [
                //         { text: 'ICBPER:', style: 'totalesLabel' },
                //         { text: doc.icbper, style: 'totalesValue' },
                //     ],
                // },
                {
                    columns: [
                        { text: 'Importe total:', style: 'totalesLabel' },
                        { text: doc.monto, style: 'totalesValue' },
                    ],
                },
            ],
            margin: [0, 5, 0, 10],
        },
        // --- DATOS EXTRA --- //
        {
            stack: [
                { text: `SON: ${numeroATexto(doc.monto)} SOLES`, style: 'datosExtra' },
                {
                    text: `CONDICIÓN DE PAGO: ${doc.pago_condicion1.nombre}`,
                    style: 'datosExtra',
                },
            ],
        },
        // --- PAGOS --- //
        ...(pagosStack ? [pagosStack] : []),
        // --- DELIVERY --- //
        ...(deliveryStack ? [deliveryStack] : []),
        // --- QR --- //
        ...(qrStack ? [qrStack] : []),
        // --- SUNAT --- //
        ...(sunatStack ? [sunatStack] : []),
        {
            text: 'GRACIAS POR SU PREFERENCIA',
            style: 'empresa_style',
            fontSize: 8,
            margin: [0, 10, 0, 0],
        },
    ].filter(Boolean)

    docDefinition.styles = {
        empresa_style: { fontSize: 10, alignment: 'center' },
        tipo_doc: { fontSize: 11, alignment: 'center', bold: true, margin: [0, 10, 0, 10] },
        datosExtra: { fontSize: 10, margin: [0, 0, 0, 1] },
        cliente_datos: { fontSize: 10, alignment: 'left', margin: [0, 0, 0, 10] },
        tableHeader: { fontSize: 10, bold: true, margin: [0, 0, 0, 1] },
        tableItem: { fontSize: 10, margin: [0, 0, 0, 1] },
        totalesLabel: { fontSize: 10, margin: [0, 0, 0, 1] },
        totalesValue: { fontSize: 10, alignment: 'right', margin: [0, 0, 0, 1] },
    }

    const fonts = {
        Roboto: {
            normal: 'src/shared/fonts/Roboto-Regular.ttf',
            bold: 'src/shared/fonts/Roboto-Bold.ttf',
        },
    }

    try {
        return await createPdfBuffer(docDefinition, fonts)
    } catch (error) {
        // Una imagen puede tener una cabecera válida y aun así estar truncada.
        // En ese caso se genera el comprobante sin logo en vez de fallar por completo.
        if (!logoNode || !String(error).includes('Invalid image')) throw error

        console.warn(`No se incluirá el logo en el PDF: ${String(error)}`)
        docDefinition.content = docDefinition.content.filter((node) => node !== logoNode)
        return createPdfBuffer(docDefinition, fonts)
    }
}

function createPdfBuffer(docDefinition, fonts) {
    return new Promise((resolve, reject) => {
        const printer = new PdfPrinter(fonts)
        const pdfDoc = printer.createPdfKitDocument(docDefinition)

        let chunks = []
        pdfDoc.on('data', (chunk) => chunks.push(chunk))
        pdfDoc.on('end', () => {
            const buffer = Buffer.concat(chunks)
            resolve(buffer)
        })
        pdfDoc.on('error', reject)
        pdfDoc.end()
    })
}

async function loadOneTransaccion(id) {
    try {
        const qry = {
            id,
            sqls: ['comprobantes_monto'],
            incl: ['socio1', 'createdBy1', 'venta_mesa1'],
            iccl: {
                venta_mesa1: {
                    incl: ['salon1'],
                },
            },
        }
        const data = await TransaccionRepository.find(qry, true)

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
    } catch (error) {
        console.log(error)
    }
}

async function lockComprobanteTipo(id, empresa, transaction) {
    return ComprobanteTipoRepository.model.findOne({
        where: { id, empresa },
        attributes: ['id', 'tipo', 'serie', 'numero', 'correlativo'],
        transaction,
        lock: transaction.LOCK.UPDATE,
    })
}

function calcularUno(item) {
    if (item.descuento_tipo != null && item.descuento_valor != null && item.descuento_valor != 0) {
        if (item.descuento_tipo == 1) {
            item.pu_desc = item.descuento_valor
        } else if (item.descuento_tipo == 2) {
            item.pu_desc = item.cantidad * item.pu * (item.descuento_valor / 100)
        }
    } else {
        item.pu_desc = 0
    }

    item.descuento = item.pu_desc
    item.total = item.cantidad * item.pu - item.descuento

    return item
}

// --- Mifact --- //
const consultarEstado = async (req, res) => {
    try {
        const item = req.query.item ? JSON.parse(req.query.item) : null

        const res_mifact = await estadoDoc(item)

        res.json({ code: 0, mifact: res_mifact })
    } catch (error) {
        res.status(500).json({ code: -1, msg: error.message, error })
    }
}

export { getComprobante, makePdf }

const downloadXml = async (req, res) => {
    try {
        const item = req.query.item ? JSON.parse(req.query.item) : null

        const res_mifact = await xmlDoc(item)

        if (res_mifact.code == 1) {
            res.json({ code: 1, msg: res_mifact.msg })
        } else {
            const { name, buffer } = res_mifact

            res.setHeader('Content-Type', 'application/xml')
            res.setHeader('Content-Disposition', `inline; filename=${name}`)
            res.send(buffer)
        }
    } catch (error) {
        res.status(500).json({ code: -1, msg: error.message, error })
    }
}

export default {
    create,
    find,
    findById,
    getPdf,
    sendMail,
    sendWhatsapp,
    downloadXml,
    actualizarPago,
    anular,
    canjear,
    resumen,

    consultarEstado,
}
