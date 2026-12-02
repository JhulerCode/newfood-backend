/**
 * Copia los datos maestros de una empresa a otra.
 *
 * Uso:
 *   node scripts/copy-empresa-maestros.mjs            -> simulación (rollback)
 *   node scripts/copy-empresa-maestros.mjs --apply    -> aplica los cambios
 *
 * Opcionales:
 *   --skip-socios
 *   --skip-colaboradores
 *
 * Variables de entorno:
 *   ORIGEN_EMPRESA_ID   (por defecto la empresa antigua)
 *   DESTINO_EMPRESA_ID  (por defecto la empresa nueva)
 */

import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { config as dotenvConfig } from 'dotenv'
import pg from 'pg'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
dotenvConfig({ path: path.resolve(__dirname, '../.env') })

const ORIGEN =
    process.env.ORIGEN_EMPRESA_ID || '4e3a40b8-79bb-47e8-a561-bbc758a55e2c'
const DESTINO =
    process.env.DESTINO_EMPRESA_ID || '9af768e5-b712-4e73-b114-89cec50023fa'

const APPLY = process.argv.includes('--apply')
const SKIP_SOCIOS = process.argv.includes('--skip-socios')
const SKIP_COLABORADORES = process.argv.includes('--skip-colaboradores')

const uuid = () => crypto.randomUUID()

const client = new pg.Client({ connectionString: process.env.DB_URI })

// --- Utilidades SQL --- //

function chunks(rows, size) {
    const result = []
    for (let i = 0; i < rows.length; i += size) result.push(rows.slice(i, i + size))
    return result
}

async function q(sql, params = []) {
    const { rows } = await client.query(sql, params)
    return rows
}

async function count(table, empresa) {
    const rows = await q(`SELECT COUNT(*)::int AS total FROM "${table}" WHERE empresa = $1`, [
        empresa,
    ])
    return rows[0].total
}

async function insertMany(table, columns, rows, jsonColumns = []) {
    if (!rows.length) return 0

    const jsonSet = new Set(jsonColumns)
    let inserted = 0

    for (const group of chunks(rows, 400)) {
        const params = []
        const values = []
        let index = 1

        for (const row of group) {
            const placeholders = columns.map((column) => {
                const value = row[column]
                params.push(
                    jsonSet.has(column) && value !== null && value !== undefined
                        ? JSON.stringify(value)
                        : (value ?? null),
                )
                return `$${index++}`
            })
            values.push(`(${placeholders.join(', ')})`)
        }

        const sql = `INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(', ')}) VALUES ${values.join(', ')}`
        await client.query(sql, params)
        inserted += group.length
    }

    return inserted
}

function mapRequired(map, value, label) {
    if (value === null || value === undefined || value === '') return null
    const mapped = map.get(value)
    if (!mapped) throw new Error(`No se encontró equivalencia para ${label}: ${value}`)
    return mapped
}

function mapOptional(map, value) {
    if (value === null || value === undefined || value === '') return null
    return map.get(value) || null
}

function ids(values) {
    return new Set(values)
}

// --- Copia --- //

async function main() {
    if (!process.env.DB_URI) throw new Error('Falta DB_URI en backend/.env')

    await client.connect()
    await client.query('BEGIN')

    try {
        console.log(`\nEmpresa origen : ${ORIGEN}`)
        console.log(`Empresa destino: ${DESTINO}`)
        console.log(`Modo           : ${APPLY ? 'APLICAR' : 'SIMULACIÓN (rollback)'}\n`)

        const [empresaOrigen] = await q(
            `SELECT id, ruc, razon_social, nombre_comercial FROM empresas WHERE id = $1`,
            [ORIGEN],
        )
        const [empresaDestino] = await q(
            `SELECT id, ruc, razon_social, nombre_comercial FROM empresas WHERE id = $1`,
            [DESTINO],
        )

        if (!empresaOrigen) throw new Error('No existe la empresa origen')
        if (!empresaDestino) throw new Error('No existe la empresa destino')

        // --- Validar que el destino no tenga ya datos maestros --- //
        const tablasBloqueantes = [
            'articulo_categorias',
            'articulos',
            'articulo_variants',
            'receta_insumos',
            'combo_articulos',
            'sucursal_articulos',
            'sucursal_articulo_variants',
            'salones',
            'mesas',
        ]

        const bloqueos = []
        for (const tabla of tablasBloqueantes) {
            const total = await count(tabla, DESTINO)
            if (total > 0) bloqueos.push(`${tabla}: ${total}`)
        }

        const totalSociosDestino = await count('socios', DESTINO)
        const totalColaboradoresDestino = await count('colaboradores', DESTINO)
        if (totalSociosDestino > 1) bloqueos.push(`socios: ${totalSociosDestino}`)
        if (totalColaboradoresDestino > 1)
            bloqueos.push(`colaboradores: ${totalColaboradoresDestino}`)

        if (bloqueos.length > 0) {
            throw new Error(
                `La empresa destino ya tiene datos maestros. No se copió nada.\n` +
                    `Detalle: ${bloqueos.join(', ')}`,
            )
        }

        // --- Cargar origen --- //
        const sourceSucursales = await q(`SELECT * FROM sucursales WHERE empresa = $1`, [ORIGEN])
        const sourceColaboradores = SKIP_COLABORADORES
            ? []
            : await q(`SELECT * FROM colaboradores WHERE empresa = $1`, [ORIGEN])
        const sourceSocios = SKIP_SOCIOS
            ? []
            : await q(`SELECT * FROM socios WHERE empresa = $1`, [ORIGEN])
        const sourceCategorias = await q(
            `SELECT * FROM articulo_categorias WHERE empresa = $1`,
            [ORIGEN],
        )
        const sourceAreas = await q(`SELECT * FROM produccion_areas WHERE empresa = $1`, [ORIGEN])
        const sourceArticulos = await q(`SELECT * FROM articulos WHERE empresa = $1`, [ORIGEN])
        const sourceVariantes = await q(`SELECT * FROM articulo_variants WHERE empresa = $1`, [
            ORIGEN,
        ])
        const sourceRecetas = await q(`SELECT * FROM receta_insumos WHERE empresa = $1`, [ORIGEN])
        const sourceCombos = await q(`SELECT * FROM combo_articulos WHERE empresa = $1`, [ORIGEN])
        const sourceSucursalArticulos = await q(
            `SELECT * FROM sucursal_articulos WHERE empresa = $1`,
            [ORIGEN],
        )
        const sourceSucursalVariantes = await q(
            `SELECT * FROM sucursal_articulo_variants WHERE empresa = $1`,
            [ORIGEN],
        )
        const sourceSalones = await q(`SELECT * FROM salones WHERE empresa = $1`, [ORIGEN])
        const sourceMesas = await q(`SELECT * FROM mesas WHERE empresa = $1`, [ORIGEN])
        const sourcePagos = await q(`SELECT * FROM pago_metodos WHERE empresa = $1`, [ORIGEN])
        const sourcePagoLinks = await q(
            `SELECT * FROM sucursal_pago_metodos WHERE empresa = $1`,
            [ORIGEN],
        )

        if (sourceArticulos.length == 0) throw new Error('La empresa origen no tiene artículos')

        // --- Destino: sucursales existentes --- //
        const destSucursales = await q(`SELECT * FROM sucursales WHERE empresa = $1`, [DESTINO])
        const destSucursalPorCodigo = new Map(
            destSucursales.map((sucursal) => [sucursal.codigo, sucursal]),
        )

        const sucursalMap = new Map()
        for (const sucursal of sourceSucursales) {
            sucursalMap.set(sucursal.id, destSucursalPorCodigo.get(sucursal.codigo) || null)
        }

        const sucursalesOmitidas = sourceSucursales.filter(
            (sucursal) => !sucursalMap.get(sucursal.id),
        )
        const sucursalPorDefecto =
            destSucursalPorCodigo.get('CHANCAS')?.id || destSucursales[0]?.id

        if (!sucursalPorDefecto) throw new Error('La empresa destino no tiene sucursales')

        // --- Destino: datos existentes --- //
        const destColaboradores = await q(`SELECT * FROM colaboradores WHERE empresa = $1`, [
            DESTINO,
        ])
        const adminDestino =
            destColaboradores.find((colaborador) => colaborador.usuario === 'admin') ||
            destColaboradores[0]
        if (!adminDestino) throw new Error('La empresa destino no tiene usuario administrador')

        const destAreas = await q(`SELECT * FROM produccion_areas WHERE empresa = $1`, [DESTINO])
        const destPagos = await q(`SELECT * FROM pago_metodos WHERE empresa = $1`, [DESTINO])
        const destPagoLinks = await q(
            `SELECT * FROM sucursal_pago_metodos WHERE empresa = $1`,
            [DESTINO],
        )

        const ahora = new Date()
        const colaboradorMap = new Map()
        const audit = (sourceColaboradorId) =>
            (sourceColaboradorId && mapOptional(colaboradorMap, sourceColaboradorId)) ||
            adminDestino.id

        // --- Colaboradores --- //
        const colaboradoresRows = []

        for (const colaborador of sourceColaboradores) {
            const nuevoId = uuid()
            colaboradorMap.set(colaborador.id, nuevoId)

            const sucursalDestino = mapOptional(sucursalMap, colaborador.sucursal)
            const sucursal = sucursalDestino
                ? sucursalDestino.id
                : colaborador.has_signin
                  ? sucursalPorDefecto
                  : null

            colaboradoresRows.push({
                id: nuevoId,
                nombres: colaborador.nombres,
                apellidos: colaborador.apellidos,
                doc_tipo: colaborador.doc_tipo,
                doc_numero: colaborador.doc_numero,
                fecha_nacimiento: colaborador.fecha_nacimiento,
                sexo: colaborador.sexo,
                correo: colaborador.correo,
                telefono: colaborador.telefono,
                ubigeo: colaborador.ubigeo,
                direccion: colaborador.direccion,
                cargo: colaborador.cargo,
                sueldo: colaborador.sueldo,
                activo: colaborador.activo,
                has_signin: colaborador.has_signin,
                usuario: colaborador.usuario,
                contrasena: colaborador.contrasena,
                lastSignin: null,
                lastUpdatePassword: colaborador.lastUpdatePassword,
                permisos: colaborador.permisos,
                vista_inicial: colaborador.vista_inicial,
                theme: colaborador.theme,
                color: colaborador.color,
                format_date: colaborador.format_date,
                menu_visible: colaborador.menu_visible,
                createdBy: adminDestino.id,
                updatedBy: adminDestino.id,
                createdAt: ahora,
                updatedAt: ahora,
                empresa: DESTINO,
                sucursal,
                // Los filtros/avances guardados pueden apuntar a IDs de la empresa antigua.
                tables: {},
                avances: {},
            })
        }

        const colaboradoresInsertados = await insertMany(
            'colaboradores',
            [
                'id',
                'nombres',
                'apellidos',
                'doc_tipo',
                'doc_numero',
                'fecha_nacimiento',
                'sexo',
                'correo',
                'telefono',
                'ubigeo',
                'direccion',
                'cargo',
                'sueldo',
                'activo',
                'has_signin',
                'usuario',
                'contrasena',
                'lastSignin',
                'lastUpdatePassword',
                'permisos',
                'vista_inicial',
                'theme',
                'color',
                'format_date',
                'menu_visible',
                'createdBy',
                'updatedBy',
                'createdAt',
                'updatedAt',
                'empresa',
                'sucursal',
                'tables',
                'avances',
            ],
            colaboradoresRows,
            ['permisos', 'tables', 'avances'],
        )

        // --- Socios (clientes y proveedores) --- //
        const sociosRows = sourceSocios
            .filter((socio) => socio.doc_numero !== '00000000')
            .map((socio) => ({
                id: uuid(),
                tipo: socio.tipo,
                doc_tipo: socio.doc_tipo,
                doc_numero: socio.doc_numero,
                nombres: socio.nombres,
                telefono: socio.telefono,
                correo: socio.correo,
                direccion: socio.direccion,
                referencia: socio.referencia,
                activo: socio.activo,
                createdBy: audit(socio.createdBy),
                updatedBy: audit(socio.updatedBy),
                createdAt: ahora,
                updatedAt: ahora,
                empresa: DESTINO,
            }))

        const sociosInsertados = await insertMany(
            'socios',
            [
                'id',
                'tipo',
                'doc_tipo',
                'doc_numero',
                'nombres',
                'telefono',
                'correo',
                'direccion',
                'referencia',
                'activo',
                'createdBy',
                'updatedBy',
                'createdAt',
                'updatedAt',
                'empresa',
            ],
            sociosRows,
        )

        // --- Categorías --- //
        const categoriaMap = new Map()
        for (const categoria of sourceCategorias) categoriaMap.set(categoria.id, uuid())

        const categoriasRows = sourceCategorias.map((categoria) => ({
            id: categoriaMap.get(categoria.id),
            tipo: categoria.tipo,
            nombre: categoria.nombre,
            color: categoria.color,
            activo: categoria.activo,
            createdBy: audit(categoria.createdBy),
            updatedBy: audit(categoria.updatedBy),
            createdAt: ahora,
            updatedAt: ahora,
            empresa: DESTINO,
        }))

        const categoriasInsertadas = await insertMany(
            'articulo_categorias',
            [
                'id',
                'tipo',
                'nombre',
                'color',
                'activo',
                'createdBy',
                'updatedBy',
                'createdAt',
                'updatedAt',
                'empresa',
            ],
            categoriasRows,
        )

        // --- Áreas de producción/impresión --- //
        const areaDestinoPorNombreYSucursal = new Map(
            destAreas.map((area) => [`${area.sucursal}:${area.nombre}`, area]),
        )
        const areaMap = new Map()
        const areasRows = []

        for (const area of sourceAreas) {
            const sucursal = mapOptional(sucursalMap, area.sucursal)
            if (!sucursal) continue

            const key = `${sucursal.id}:${area.nombre}`
            const existente = areaDestinoPorNombreYSucursal.get(key)
            if (existente) {
                areaMap.set(area.id, existente.id)
                continue
            }

            const nuevoId = uuid()
            areaMap.set(area.id, nuevoId)
            areasRows.push({
                id: nuevoId,
                nombre: area.nombre,
                impresora: area.impresora,
                activo: area.activo,
                createdBy: audit(area.createdBy),
                updatedBy: audit(area.updatedBy),
                createdAt: ahora,
                updatedAt: ahora,
                impresora_tipo: area.impresora_tipo,
                empresa: DESTINO,
                sucursal: sucursal.id,
                impresora_display_name: area.impresora_display_name,
                impresora_config: area.impresora_config,
            })
            areaDestinoPorNombreYSucursal.set(key, { id: nuevoId, nombre: area.nombre })
        }

        const areasInsertadas = await insertMany(
            'produccion_areas',
            [
                'id',
                'nombre',
                'impresora',
                'activo',
                'createdBy',
                'updatedBy',
                'createdAt',
                'updatedAt',
                'impresora_tipo',
                'empresa',
                'sucursal',
                'impresora_display_name',
                'impresora_config',
            ],
            areasRows,
            ['impresora_config'],
        )

        // --- Artículos --- //
        const articuloMap = new Map()
        for (const articulo of sourceArticulos) articuloMap.set(articulo.id, uuid())

        const articulosRows = sourceArticulos.map((articulo) => ({
            id: articuloMap.get(articulo.id),
            codigo_barra: articulo.codigo_barra,
            nombre: articulo.nombre,
            unidad: articulo.unidad,
            marca: articulo.marca,
            activo: articulo.activo,
            tipo: articulo.tipo,
            categoria: mapRequired(categoriaMap, articulo.categoria, 'categoría'),
            produccion_area: mapOptional(areaMap, articulo.produccion_area),
            has_receta: articulo.has_receta,
            is_combo: articulo.is_combo,
            igv_afectacion: articulo.igv_afectacion,
            precio_venta: articulo.precio_venta,
            precios_semana: articulo.precios_semana,
            stock: 0,
            createdBy: audit(articulo.createdBy),
            updatedBy: audit(articulo.updatedBy),
            createdAt: ahora,
            updatedAt: ahora,
            empresa: DESTINO,
            has_variants: articulo.has_variants,
            variants_different_prices: articulo.variants_different_prices,
        }))

        const articulosInsertados = await insertMany(
            'articulos',
            [
                'id',
                'codigo_barra',
                'nombre',
                'unidad',
                'marca',
                'activo',
                'tipo',
                'categoria',
                'produccion_area',
                'has_receta',
                'is_combo',
                'igv_afectacion',
                'precio_venta',
                'precios_semana',
                'stock',
                'createdBy',
                'updatedBy',
                'createdAt',
                'updatedAt',
                'empresa',
                'has_variants',
                'variants_different_prices',
            ],
            articulosRows,
            ['precios_semana'],
        )

        // --- Variantes --- //
        // Regla del sistema: la variante por defecto tiene el mismo ID que el artículo.
        const varianteMap = new Map()
        for (const variante of sourceVariantes) {
            const nuevoId =
                variante.id === variante.articulo
                    ? articuloMap.get(variante.articulo)
                    : uuid()
            varianteMap.set(variante.id, nuevoId)
        }

        const variantesRows = sourceVariantes.map((variante) => ({
            id: varianteMap.get(variante.id),
            articulo: mapRequired(articuloMap, variante.articulo, 'artículo de variante'),
            sku: variante.sku,
            codigo_barras: variante.codigo_barras,
            price: variante.price,
            activo: variante.activo,
            empresa: DESTINO,
            createdBy: audit(variante.createdBy),
            updatedBy: audit(variante.updatedBy),
            createdAt: ahora,
            updatedAt: ahora,
            nombre: variante.nombre,
        }))

        const variantesInsertadas = await insertMany(
            'articulo_variants',
            [
                'id',
                'articulo',
                'sku',
                'codigo_barras',
                'price',
                'activo',
                'empresa',
                'createdBy',
                'updatedBy',
                'createdAt',
                'updatedAt',
                'nombre',
            ],
            variantesRows,
        )

        // --- Recetas --- //
        const recetasRows = sourceRecetas.map((receta) => ({
            id: uuid(),
            articulo_principal: mapRequired(
                articuloMap,
                receta.articulo_principal,
                'artículo principal de receta',
            ),
            articulo: mapRequired(articuloMap, receta.articulo, 'insumo de receta'),
            cantidad: receta.cantidad,
            orden: receta.orden,
            createdBy: audit(receta.createdBy),
            updatedBy: audit(receta.updatedBy),
            createdAt: ahora,
            updatedAt: ahora,
            empresa: DESTINO,
            articulo_principal_variant: mapRequired(
                varianteMap,
                receta.articulo_principal_variant,
                'variante principal de receta',
            ),
            articulo_variant: mapRequired(
                varianteMap,
                receta.articulo_variant,
                'variante de insumo de receta',
            ),
        }))

        const recetasInsertadas = await insertMany(
            'receta_insumos',
            [
                'id',
                'articulo_principal',
                'articulo',
                'cantidad',
                'orden',
                'createdBy',
                'updatedBy',
                'createdAt',
                'updatedAt',
                'empresa',
                'articulo_principal_variant',
                'articulo_variant',
            ],
            recetasRows,
        )

        // --- Combos --- //
        const combosRows = sourceCombos.map((combo) => ({
            id: uuid(),
            articulo_principal: mapRequired(
                articuloMap,
                combo.articulo_principal,
                'artículo principal de combo',
            ),
            articulo: mapRequired(articuloMap, combo.articulo, 'componente de combo'),
            cantidad: combo.cantidad,
            orden: combo.orden,
            createdBy: audit(combo.createdBy),
            updatedBy: audit(combo.updatedBy),
            createdAt: ahora,
            updatedAt: ahora,
            empresa: DESTINO,
            articulo_variant: mapRequired(
                varianteMap,
                combo.articulo_variant,
                'variante de componente de combo',
            ),
        }))

        const combosInsertados = await insertMany(
            'combo_articulos',
            [
                'id',
                'articulo_principal',
                'articulo',
                'cantidad',
                'orden',
                'createdBy',
                'updatedBy',
                'createdAt',
                'updatedAt',
                'empresa',
                'articulo_variant',
            ],
            combosRows,
        )

        // --- Artículos por sucursal --- //
        const sucursalArticulosOrigen = sourceSucursalArticulos.filter((fila) =>
            sucursalMap.get(fila.sucursal),
        )

        const sucursalArticulosRows = sucursalArticulosOrigen.map((fila) => ({
            id: uuid(),
            sucursal: mapRequired(sucursalMap, fila.sucursal, 'sucursal de artículo').id,
            articulo: mapRequired(articuloMap, fila.articulo, 'artículo de sucursal'),
            estado: fila.estado,
            empresa: DESTINO,
            createdBy: audit(fila.createdBy),
            updatedBy: audit(fila.updatedBy),
            createdAt: ahora,
            updatedAt: ahora,
            stock: 0,
            impresion_area: mapOptional(areaMap, fila.impresion_area),
        }))

        const sucursalArticulosInsertados = await insertMany(
            'sucursal_articulos',
            [
                'id',
                'sucursal',
                'articulo',
                'estado',
                'empresa',
                'createdBy',
                'updatedBy',
                'createdAt',
                'updatedAt',
                'stock',
                'impresion_area',
            ],
            sucursalArticulosRows,
        )

        // --- Variantes por sucursal --- //
        const sucursalVariantesOrigen = sourceSucursalVariantes.filter((fila) =>
            sucursalMap.get(fila.sucursal),
        )

        const sucursalVariantesRows = sucursalVariantesOrigen.map((fila) => ({
            id: uuid(),
            sucursal: mapRequired(sucursalMap, fila.sucursal, 'sucursal de variante').id,
            articulo: mapRequired(articuloMap, fila.articulo, 'artículo de variante de sucursal'),
            articulo_variant: mapRequired(
                varianteMap,
                fila.articulo_variant,
                'variante de sucursal',
            ),
            estado: fila.estado,
            stock: 0,
            empresa: DESTINO,
            createdBy: audit(fila.createdBy),
            updatedBy: audit(fila.updatedBy),
            createdAt: ahora,
            updatedAt: ahora,
        }))

        const sucursalVariantesInsertadas = await insertMany(
            'sucursal_articulo_variants',
            [
                'id',
                'sucursal',
                'articulo',
                'articulo_variant',
                'estado',
                'stock',
                'empresa',
                'createdBy',
                'updatedBy',
                'createdAt',
                'updatedAt',
            ],
            sucursalVariantesRows,
        )

        // --- Salones y mesas --- //
        const salonMap = new Map()
        const salonesRows = []

        for (const salon of sourceSalones) {
            const sucursal = mapOptional(sucursalMap, salon.sucursal)
            if (!sucursal) continue

            const nuevoId = uuid()
            salonMap.set(salon.id, nuevoId)
            salonesRows.push({
                id: nuevoId,
                nombre: salon.nombre,
                activo: salon.activo,
                createdBy: audit(salon.createdBy),
                updatedBy: audit(salon.updatedBy),
                createdAt: ahora,
                updatedAt: ahora,
                empresa: DESTINO,
                sucursal: sucursal.id,
            })
        }

        const salonesInsertados = await insertMany(
            'salones',
            [
                'id',
                'nombre',
                'activo',
                'createdBy',
                'updatedBy',
                'createdAt',
                'updatedAt',
                'empresa',
                'sucursal',
            ],
            salonesRows,
        )

        const mesaMap = new Map()
        for (const mesa of sourceMesas) {
            if (salonMap.get(mesa.salon)) mesaMap.set(mesa.id, uuid())
        }

        const mesasRows = sourceMesas
            .filter((mesa) => mesaMap.has(mesa.id))
            .map((mesa) => ({
                id: mesaMap.get(mesa.id),
                nombre: mesa.nombre,
                activo: mesa.activo,
                salon: mapRequired(salonMap, mesa.salon, 'salón de mesa'),
                unida: mesa.unida,
                unidos: Array.isArray(mesa.unidos)
                    ? mesa.unidos.map((id) => mesaMap.get(id)).filter(Boolean)
                    : [],
                createdBy: audit(mesa.createdBy),
                updatedBy: audit(mesa.updatedBy),
                createdAt: ahora,
                updatedAt: ahora,
                empresa: DESTINO,
            }))

        const mesasInsertadas = await insertMany(
            'mesas',
            [
                'id',
                'nombre',
                'activo',
                'salon',
                'unida',
                'unidos',
                'createdBy',
                'updatedBy',
                'createdAt',
                'updatedAt',
                'empresa',
            ],
            mesasRows,
            ['unidos'],
        )

        // --- Métodos de pago y sus vínculos con sucursal --- //
        const pagoDestinoPorNombre = new Map(destPagos.map((pago) => [pago.nombre, pago]))
        const pagoMap = new Map()
        const pagosRows = []

        for (const pago of sourcePagos) {
            const existente = pagoDestinoPorNombre.get(pago.nombre)
            if (existente) {
                pagoMap.set(pago.id, existente.id)
                continue
            }

            const nuevoId = uuid()
            pagoMap.set(pago.id, nuevoId)
            pagosRows.push({
                id: nuevoId,
                nombre: pago.nombre,
                color: pago.color,
                activo: pago.activo,
                empresa: DESTINO,
                createdBy: audit(pago.createdBy),
                updatedBy: audit(pago.updatedBy),
                createdAt: ahora,
                updatedAt: ahora,
            })
            pagoDestinoPorNombre.set(pago.nombre, { id: nuevoId, nombre: pago.nombre })
        }

        const pagosInsertados = await insertMany(
            'pago_metodos',
            [
                'id',
                'nombre',
                'color',
                'activo',
                'empresa',
                'createdBy',
                'updatedBy',
                'createdAt',
                'updatedAt',
            ],
            pagosRows,
        )

        const pagoLinkExistente = ids(
            destPagoLinks.map((link) => `${link.sucursal}:${link.pago_metodo}`),
        )
        const pagoLinksRows = []

        for (const link of sourcePagoLinks) {
            const sucursal = mapOptional(sucursalMap, link.sucursal)
            const pago = mapOptional(pagoMap, link.pago_metodo)
            if (!sucursal || !pago) continue

            const key = `${sucursal.id}:${pago}`
            if (pagoLinkExistente.has(key)) continue
            pagoLinkExistente.add(key)

            pagoLinksRows.push({
                id: uuid(),
                sucursal: sucursal.id,
                pago_metodo: pago,
                estado: link.estado,
                empresa: DESTINO,
                createdBy: audit(link.createdBy),
                updatedBy: audit(link.updatedBy),
                createdAt: ahora,
                updatedAt: ahora,
            })
        }

        const pagoLinksInsertados = await insertMany(
            'sucursal_pago_metodos',
            [
                'id',
                'sucursal',
                'pago_metodo',
                'estado',
                'empresa',
                'createdBy',
                'updatedBy',
                'createdAt',
                'updatedAt',
            ],
            pagoLinksRows,
        )

        // --- Validación de conteos --- //
        const esperado = {
            articulo_categorias: sourceCategorias.length,
            articulos: sourceArticulos.length,
            articulo_variants: sourceVariantes.length,
            receta_insumos: sourceRecetas.length,
            combo_articulos: sourceCombos.length,
            sucursal_articulos: sucursalArticulosRows.length,
            sucursal_articulo_variants: sucursalVariantesRows.length,
            salones: salonesRows.length,
            mesas: mesasRows.length,
            produccion_areas: destAreas.length + areasRows.length,
            pago_metodos: destPagos.length + pagosRows.length,
            sucursal_pago_metodos: destPagoLinks.length + pagoLinksRows.length,
            socios: totalSociosDestino + sociosRows.length,
            colaboradores: totalColaboradoresDestino + colaboradoresRows.length,
        }

        const resultado = []
        for (const [tabla, totalEsperado] of Object.entries(esperado)) {
            const total = await count(tabla, DESTINO)
            resultado.push({
                tabla,
                esperado: totalEsperado,
                obtenido: total,
                ok: total === totalEsperado,
            })
        }

        console.table(resultado)

        const fallos = resultado.filter((fila) => !fila.ok)
        if (fallos.length > 0) {
            throw new Error(
                `La validación falló en: ${fallos
                    .map((fila) => `${fila.tabla} (esperado ${fila.esperado}, obtenido ${fila.obtenido})`)
                    .join(', ')}`,
            )
        }

        console.log('\nResumen de la copia:')
        console.table({
            'Colaboradores': colaboradoresInsertados,
            'Clientes/proveedores': sociosInsertados,
            'Categorías': categoriasInsertadas,
            'Áreas de impresión': areasInsertadas,
            'Artículos': articulosInsertados,
            'Variantes': variantesInsertadas,
            'Recetas': recetasInsertadas,
            'Combos': combosInsertados,
            'Artículos por sucursal': sucursalArticulosInsertados,
            'Variantes por sucursal': sucursalVariantesInsertadas,
            'Salones': salonesInsertados,
            'Mesas': mesasInsertadas,
            'Métodos de pago': pagosInsertados,
            'Vínculos pago/sucursal': pagoLinksInsertados,
        })

        if (sucursalesOmitidas.length > 0) {
            console.log(
                `\nSucursales omitidas (no existen en destino): ${sucursalesOmitidas
                    .map((sucursal) => sucursal.codigo)
                    .join(', ')}`,
            )
        }

        console.log(
            '\nTipos de comprobante: NO se copiaron (según decisión). Configúralos manualmente.',
        )
        console.log('Stock inicial: 0 (no se copió kardex).')
        console.log('Historial de ventas/compras/caja: NO se copió.')
        console.log(
            'Usuarios: se copiaron con la misma contraseña; se reiniciaron sus filtros/avances guardados.',
        )

        if (APPLY) {
            await client.query('COMMIT')
            console.log('\n✅ Cambios aplicados y confirmados.')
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
