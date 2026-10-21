import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import assert from 'node:assert/strict'
import { test } from 'node:test'

// Run the real handler and SQL builders without credentials or database mutations.
function cargar() {
  const calls = []
  let rows = []
  const source = readFileSync(new URL('../api/reporteLab.js', import.meta.url), 'utf8')
    .replace(/^import .*$/gm, '')
    .replace('const bigquery = crearClienteBigQuery()', 'const bigquery = mock')
    .replace(/export async function /g, 'async function ')
    .replace('export default async function (', 'async function handler(')
  const context = vm.createContext({
    process: { env: {} }, URL, Buffer, console,
    mock: { query: async options => { calls.push(options); return [rows] } }
  })
  vm.runInContext(source, context)
  return { context, calls, rows: value => { rows = value } }
}

test('options retain combined filters, bind values and reject unknown columns', async () => {
  const { context: c, calls, rows } = cargar()
  rows([{ valor: 'A' }, { valor: 'B' }])
  for (const field of ['generador', 'producto_cliente', 'transportista', 'tipo_contenedor']) {
    const result = await c.buscarOpciones(field, { cliente: "O'Reilly", ubicacion: 'Zona A' }, 'texto', 30)
    assert.equal(JSON.stringify(result), '["A","B"]')
    const sql = calls.at(-1)
    assert.match(sql.query, /`Cliente`/)
    assert.match(sql.query, /`Zona de recepción`/)
    assert.equal(sql.params.cliente, "O'Reilly")
    assert.equal(sql.params.search, 'texto')
    assert.equal(sql.params.limit, 30)
    assert.ok(!sql.query.includes("O'Reilly"))
  }
  await assert.rejects(c.buscarOpciones('toString'))
  await assert.rejects(c.buscarOpciones('x` FROM other_table'))
})

test('statistics count rows and group by the current date and zone columns', async () => {
  const { context: c, calls, rows } = cargar()
  rows([{ fecha_ingreso: '2026-10-21', ubicacion: 'A', cantidad: '3' }])
  const result = await c.obtenerEstadisticas({ tipo_contenedor: 'Tanque' })
  assert.equal(result.total, 3)
  assert.equal(result.resultados[0].cantidad, 3)
  assert.match(calls[0].query, /COUNT\(\*\) AS cantidad/)
  assert.match(calls[0].query, /GROUP BY `Fecha`, `Zona de recepción`/)
})

test('records select all aliases as strings and bind a finite integer limit', async () => {
  const { context: c, calls } = cargar()
  await c.obtenerRegistros({}, 200.8)
  const { query, params } = calls[0]
  for (const alias of ['fecha_ingreso', 'pedido_venta', 'producto_cliente', 'clasificacion_sigersol', 'cliente', 'transportista', 'generador', 'ubicacion', 'coordenadas', 'tipo_contenedor']) {
    assert.ok(query.includes(`AS ${alias}`))
  }
  assert.match(query, /CAST\(`Fecha` AS STRING\) AS fecha_ingreso/)
  assert.match(query, /ORDER BY `Fecha` DESC/)
  assert.equal(params.limit, 200)
})

test('writes use allowed columns, nullable typed parameters and DATE/TIME casts', async () => {
  const { context: c, calls } = cargar()
  await c.crearRegistro({ fecha_ingreso: '2026-10-21', hora_ingreso: '08:30:00', pedido_venta: 123 })
  assert.match(calls[0].query, /CAST\(@fecha_ingreso AS DATE\)/)
  assert.match(calls[0].query, /CAST\(@hora_ingreso AS TIME\)/)
  assert.match(calls[0].query, /CAST\(@hora_salida AS TIME\)/)
  assert.equal(calls[0].params.hora_salida, null)
  assert.equal(calls[0].types.hora_salida, 'STRING')
  assert.equal(calls[0].params.pedido_venta, '123')
  await c.actualizarRegistro('123', { hora_salida: '17:00:00', fecha_ingreso: '2026-10-22', tipo: 'old' })
  assert.match(calls[1].query, /`Hora Salida` = CAST\(@hora_salida AS TIME\)/)
  assert.ok(!calls[1].query.includes('`Generador` ='))
  assert.ok(!calls[1].query.includes('`Tipo`'))
  await c.eliminarRegistro('123')
  assert.match(calls[2].query, /WHERE `No_ Pedido de Venta` = @pedido_venta/)
})

test('handler preserves response envelopes and supports parsed Vercel request bodies', async () => {
  const { context: c, rows } = cargar()
  for (const action of ['opciones&field=generador', 'estadisticas', 'registros']) {
    rows(action.startsWith('opciones') ? [{ valor: 'A' }] : [])
    const res = { setHeader() {}, end(value) { this.body = JSON.parse(value) } }
    await c.handler({ method: 'GET', url: `/api/reporteLab?action=${action}` }, res)
    assert.equal(res.statusCode, 200)
    assert.equal(res.body.success, true)
    assert.ok('data' in res.body)
  }
  const res = { setHeader() {}, end(value) { this.body = JSON.parse(value) } }
  await c.handler({ method: 'PUT', url: '/api/reporteLab', body: { pedido_venta: '123', hora_salida: '17:00:00' } }, res)
  assert.equal(res.statusCode, 200)
  assert.equal(res.body.success, true)
})
