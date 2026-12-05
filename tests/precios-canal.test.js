import assert from 'node:assert/strict'
import test from 'node:test'

import {
    construirPreciosSemana,
    normalizarConfigPrecios,
    resolverPrecio,
} from '../src/core/articulos/sPreciosCanalCore.js'

const canalConfig = {
    3: [
        { dia: null, precio: 22 },
        { dia: 2, precio: 19 },
    ],
}

test('la promo del canal tiene prioridad sobre el estándar del canal', () => {
    assert.equal(resolverPrecio(canalConfig, '3', 2, 18), 19)
    assert.equal(resolverPrecio(canalConfig, '3', 4, 18), 22)
})

test('si el canal no tiene configuración se usa el precio base e ignora precios_semana', () => {
    assert.equal(resolverPrecio({}, '3', 2, 18), 18)
    assert.equal(resolverPrecio({}, '3', 4, 18), 18)
})

test('un canal configurado solo con promo usa el precio base el resto de días', () => {
    const soloPromo = { 1: [{ dia: 2, precio: 15 }] }
    assert.equal(resolverPrecio(soloPromo, '1', 2, 18), 15)
    assert.equal(resolverPrecio(soloPromo, '1', 4, 18), 18)
})

test('construirPreciosSemana devuelve null cuando no hay promociones', () => {
    assert.equal(construirPreciosSemana({ 3: [{ dia: null, precio: 22 }] }, '3'), null)

    const dias = construirPreciosSemana(canalConfig, '3')
    assert.equal(dias.length, 7)
    assert.equal(dias[2].pu, 19)
    assert.equal(dias[4].pu, null)
})

test('normalizarConfigPrecios acepta vacíos y rechaza negativos', () => {
    const ok = normalizarConfigPrecios({
        estandar: 22,
        dias: [{ id: 2, pu: 19 }, { id: 4, pu: '' }],
    })

    assert.equal(ok.estandar, 22)
    assert.equal(ok.dias[2].pu, 19)
    assert.equal(ok.dias[4].pu, null)

    assert.equal(normalizarConfigPrecios({ estandar: -1 }), undefined)
    assert.equal(normalizarConfigPrecios({ estandar: 10, dias: [{ id: 9, pu: 1 }] }), undefined)
})
