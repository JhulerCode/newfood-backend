import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

// Run the real updateBulk handler with isolated repositories; no DB connection.
const source = readFileSync(new URL('../src/core/articulos/cArticulos.js', import.meta.url), 'utf8')
const handler = source.slice(
    source.indexOf('const updateBulk = async'),
    source.indexOf('const syncSucursales = async'),
)

function buildHandler({ hasVariants = false, variantUpdateCalls = [] } = {}) {
    const transaction = {
        commit: async () => {},
        rollback: async () => assert.fail('unexpected rollback'),
    }
    const context = {
        sequelize: { transaction: async () => transaction },
        ArticuloRepository: {
            update: async () => true,
            model: {
                findAll: async ({ where }) => {
                    assert.deepEqual({ ...where }, { id: ['combo'], empresa: 'company', has_variants: false })
                    return hasVariants ? [] : [{ id: 'combo' }]
                },
            },
        },
        ArticuloVariantRepository: {
            update: async (where, data, tx) => {
                assert.equal(tx, transaction)
                variantUpdateCalls.push({ where, data })
                return true
            },
        },
        resUpdateFalse: () => assert.fail('unexpected resUpdateFalse'),
    }

    return vm.runInNewContext(`${handler}\nupdateBulk`, context)
}

test('updateBulk activa la variante por defecto de artículos sin variantes', async () => {
    const calls = []
    const updateBulk = buildHandler({ variantUpdateCalls: calls })

    await updateBulk(
        { user: { empresa: 'company', colaborador: 'user' }, body: { ids: ['combo'], prop: 'activo', val: true } },
        { json: (value) => assert.equal(value.code, 0) },
    )

    assert.equal(
        JSON.stringify(calls),
        JSON.stringify([
            {
                where: { id: ['combo'], empresa: 'company' },
                data: { activo: true, updatedBy: 'user' },
            },
        ]),
    )
})

test('updateBulk no toca variantes cuando el campo no es activo', async () => {
    const calls = []
    const updateBulk = buildHandler({ variantUpdateCalls: calls })

    await updateBulk(
        { user: { empresa: 'company', colaborador: 'user' }, body: { ids: ['combo'], prop: 'precio_venta', val: 56 } },
        { json: (value) => assert.equal(value.code, 0) },
    )

    assert.deepEqual(calls, [])
})
