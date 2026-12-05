import { Router } from "express"
import controller from "./cArticulos.js"
import verifyPermiso from '#http/middlewares/verifyPermiso.js'
import { uploadMem } from '#http/middlewares/uploadFiles.js'

const router = Router()

router.get(
    '/',
    verifyPermiso([
        'vInsumos:listar',
        'vProductos:listar',
        'vCombos:listar',
        'vPedidos:crear', 'vPedidos:addProductos',
    ]),
    controller.find
)

router.post(
    '/',
    verifyPermiso([
        'vInsumos:crear', 'vInsumos:clonar',
        'vProductos:crear', 'vProductos:clonar',
        'vCombos:crear',
    ]),
    uploadMem.single('archivo'),
    controller.create
)

router.patch(
    '/:id',
    verifyPermiso([
        'vInsumos:editar',
        'vProductos:editar',
        'vCombos:editar',
    ]),
    uploadMem.single('archivo'),
    controller.update
)

router.get(
    '/variants',
    verifyPermiso([
        'vInsumos:listar',
        'vProductos:listar',
        'vPedidos:crear',
        'vPedidos:addProductos',
        'vCompras:crear',
        'vCompras:editar',
        'vInventarioProductos:ajusteStock',
        'vInventarioInsumos:ajusteStock',
        'vProductos:ajusteStock',
        'vInsumos:ajusteStock',
    ]),
    controller.findVariants,
)

router.patch(
    '/variants/:id',
    verifyPermiso(['vProductos:editar', 'vInsumos:editar']),
    controller.updateVariant,
)

router.get(
    '/precios-canal',
    verifyPermiso(['vProductos:listar', 'vInsumos:listar', 'vCombos:listar']),
    controller.findPreciosCanal,
)

router.post(
    '/precios-canal',
    verifyPermiso(['vProductos:editar', 'vInsumos:editar', 'vCombos:editar']),
    controller.updatePreciosCanal,
)

router.get(
    '/uno/:id',
    verifyPermiso([
        'vInsumos:editar', 'vInsumos:clonar',
        'vProductos:editar', 'vProductos:clonar',
        'vCombos:editar',
    ]),
    controller.findById
)

router.delete(
    '/:id',
    verifyPermiso([
        'vInsumos:eliminar',
        'vProductos:eliminar',
        'vCombos:eliminar',
    ]),
    controller.delet
)

router.post(
    '/bulk',
    verifyPermiso([
        'vInsumos:crearBulk',
        'vProductos:crearBulk',
    ]),
    controller.createBulk
)

router.post(
    '/sync-sucursales',
    verifyPermiso([
        'vInsumos:editarBulk',
        'vProductos:editarBulk',
        'vCombos:editar',
    ]),
    controller.syncSucursales
)

router.patch(
    '/bulk/:id',
    verifyPermiso([
        'vInsumos:editarBulk',
        'vProductos:editarBulk',
    ]),
    controller.updateBulk
)

router.delete(
    '/bulk/:id',
    verifyPermiso([
        'vInsumos:eliminarBulk',
        'vProductos:eliminarBulk',
    ]),
    controller.deleteBulk
)

export default router
