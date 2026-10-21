import { BigQuery } from '@google-cloud/bigquery'
import fs from 'fs'
import path from 'path'

const TABLE = '`light-height-446600-i4.lab_historico.control_cisternas`'

const projectId = process.env.GCP_PROJECT_ID || 'light-height-446600-i4'

function crearClienteBigQuery() {
  try {
    if (process.env.GCP_CREDENTIALS) {
      const credentials = JSON.parse(process.env.GCP_CREDENTIALS)
      if (credentials.private_key) credentials.private_key = credentials.private_key.replace(/\\n/g, '\n')
      return new BigQuery({ projectId, credentials })
    }

    if (process.env.GCP_CLIENT_EMAIL && process.env.GCP_PRIVATE_KEY) {
      return new BigQuery({
        projectId,
        credentials: {
          client_email: process.env.GCP_CLIENT_EMAIL,
          private_key: process.env.GCP_PRIVATE_KEY.replace(/\\n/g, '\n')
        }
      })
    }

    if (process.env.GOOGLE_APPLICATION_CREDENTIALS || process.env.GOOGLE_CLOUD_PROJECT) {
      return new BigQuery({ projectId })
    }

    const localCredentialsPath = path.resolve(process.cwd(), 'configGoogle', 'credentialsPath.json')
    if (fs.existsSync(localCredentialsPath)) {
      return new BigQuery({ projectId, keyFilename: localCredentialsPath })
    }

    throw new Error(
      'Credenciales de BigQuery no configuradas. Define GCP_CREDENTIALS, ' +
      'GCP_CLIENT_EMAIL/GCP_PRIVATE_KEY o GOOGLE_APPLICATION_CREDENTIALS.'
    )
  } catch (error) {
    console.error('❌ Error configurando BigQuery:', error.message)
    throw error
  }
}

const bigquery = crearClienteBigQuery()

const FIELDS = {
  fecha_ingreso: '`Fecha`',
  pedido_venta: '`No_ Pedido de Venta`',
  generador: '`Generador`',
  producto_cliente: '`Nombre Producto Cliente`',
  transportista: '`Transportista`',
  tratamiento: '`Nombre tratamiento`',
  ubicacion: '`Zona de recepción`',
  hora_ingreso: '`Hora Ingreso`',
  hora_salida: '`Hora Salida`',
  residuo: '`Residuo`',
  clasificacion_sigersol: '`Clasificación Sigersol`',
  cliente: '`Cliente`',
  coordenadas: '`Coordenadas`',
  tipo_contenedor: '`Tipo Contenedor`'
}

function limitar(value, fallback, maximum) {
  const number = Number(value)
  return Number.isFinite(number) ? Math.min(Math.max(Math.trunc(number) || fallback, 1), maximum) : fallback
}

function valorSql(field) {
  if (field === 'fecha_ingreso') return 'CAST(@fecha_ingreso AS DATE)'
  if (field === 'hora_ingreso' || field === 'hora_salida') return `CAST(@${field} AS TIME)`
  return `@${field}`
}

function parametrosEscritura(datos, fields) {
  return Object.fromEntries(fields.map(field => {
    const value = datos[field]
    return [field, value == null || value === '' ? null : String(value)]
  }))
}

async function ejecutarEscritura(query, params) {
  // Explicit types also allow nullable DATE and TIME inputs.
  const types = Object.fromEntries(Object.keys(params).map(field => [field, 'STRING']))
  await bigquery.query({ query, params, types })
  cache.clear()
}

const cache = new Map()
const CACHE_TTL = 30000

function normalizarSql(expression) {
  return `REGEXP_REPLACE(LOWER(NORMALIZE(TRIM(CAST(${expression} AS STRING)), NFD)), r'\\pM', '')`
}

function filtrosDesdeQuery(query) {
  return Object.keys(FIELDS).reduce((result, field) => {
    const value = typeof query[field] === 'string' ? query[field].trim() : ''
    if (value) result[field] = value
    return result
  }, {})
}

function construirWhere(filters, excludedField = null) {
  const clauses = []
  const params = {}
  Object.entries(filters).forEach(([field, value]) => {
    if (field === excludedField || !Object.hasOwn(FIELDS, field)) return
    clauses.push(`${normalizarSql(FIELDS[field])} = ${normalizarSql(`@${field}`)}`)
    params[field] = value
  })
  return { clauses, params }
}

async function consultar(query, params) {
  const key = JSON.stringify([query, params])
  const cached = cache.get(key)
  if (cached && Date.now() - cached.createdAt < CACHE_TTL) return cached.data

  try {
    const [rows] = await bigquery.query({ query, params })
    cache.set(key, { createdAt: Date.now(), data: rows })
    return rows
  } catch (error) {
    console.error('❌ Error en consulta BigQuery:', error)
    throw error
  }
}

// --- CONSULTAS Y LECTURAS ---

export async function buscarOpciones(field, filters = {}, search = '', limit = 30) {
  if (!Object.hasOwn(FIELDS, field)) throw new Error('Filtro no válido')
  const column = FIELDS[field]
  const where = construirWhere(filters, field)
  const clauses = [...where.clauses, `${column} IS NOT NULL`, `TRIM(CAST(${column} AS STRING)) != ''`]
  const params = { ...where.params }
  if (search.trim()) {
    clauses.push(`${normalizarSql(column)} LIKE CONCAT('%', ${normalizarSql('@search')}, '%')`)
    params.search = search.trim()
  }
  const safeLimit = limitar(limit, 30, 50)
  const query = `
    SELECT ARRAY_AGG(TRIM(CAST(${column} AS STRING)) ORDER BY TRIM(CAST(${column} AS STRING)) LIMIT 1)[OFFSET(0)] AS valor
    FROM ${TABLE}
    WHERE ${clauses.join(' AND ')}
    GROUP BY ${normalizarSql(column)}
    ORDER BY valor
    LIMIT @limit
  `
  return (await consultar(query, { ...params, limit: safeLimit })).map(row => row.valor).filter(Boolean)
}

export async function obtenerEstadisticas(filters = {}) {
  const where = construirWhere(filters)
  const ubicacion = FIELDS.ubicacion
  const fecha = FIELDS.fecha_ingreso

  const clauses = [
    ...where.clauses,
    `${ubicacion} IS NOT NULL`,
    `TRIM(CAST(${ubicacion} AS STRING)) != ''`,
    `${fecha} IS NOT NULL`
  ]

  const query = `
    SELECT
      CAST(${fecha} AS STRING) AS fecha_ingreso,
      CAST(${ubicacion} AS STRING) AS ubicacion,
      COUNT(*) AS cantidad
    FROM ${TABLE}
    WHERE ${clauses.join(' AND ')}
    GROUP BY ${fecha}, ${ubicacion}
    ORDER BY fecha_ingreso ASC, cantidad DESC
  `

  const resultados = (await consultar(query, where.params)).map(row => ({
    fecha_ingreso: row.fecha_ingreso,
    ubicacion: row.ubicacion,
    cantidad: Number(row.cantidad) || 0
  }))

  return { total: resultados.reduce((sum, row) => sum + row.cantidad, 0), resultados }
}

export async function obtenerRegistros(filters = {}, limit = 200) {
  const where = construirWhere(filters)
  const safeLimit = limitar(limit, 200, 1000)

  const query = `
    SELECT
      ${Object.entries(FIELDS).map(([alias, column]) => `CAST(${column} AS STRING) AS ${alias}`).join(',\n      ')}
    FROM ${TABLE}
    ${where.clauses.length ? `WHERE ${where.clauses.join(' AND ')}` : ''}
    ORDER BY ${FIELDS.fecha_ingreso} DESC
    LIMIT @limit
  `

  return await consultar(query, { ...where.params, limit: safeLimit })
}

// --- ESCRITURA Y MODIFICACIÓN ---

export async function crearRegistro(datos) {
  const fields = Object.keys(FIELDS)
  const query = `
    INSERT INTO ${TABLE} (${fields.map(field => FIELDS[field]).join(', ')})
    VALUES (${fields.map(valorSql).join(', ')})
  `
  await ejecutarEscritura(query, parametrosEscritura(datos, fields))
  return { message: 'Registro creado exitosamente' }
}

export async function actualizarRegistro(pedido_venta, datos) {
  if (!pedido_venta) throw new Error('Se requiere el "Pedido de Venta" para actualizar.')
  const fields = Object.keys(FIELDS).filter(field => field !== 'pedido_venta' && Object.hasOwn(datos, field))
  if (!fields.length) throw new Error('No hay campos válidos para actualizar.')
  const query = `
    UPDATE ${TABLE}
    SET ${fields.map(field => `${FIELDS[field]} = ${valorSql(field)}`).join(', ')}
    WHERE ${FIELDS.pedido_venta} = @pedido_venta
  `
  await ejecutarEscritura(query, { ...parametrosEscritura(datos, fields), pedido_venta: String(pedido_venta) })
  return { message: 'Registro actualizado exitosamente' }
}

export async function eliminarRegistro(pedido_venta) {
  if (!pedido_venta) throw new Error('Se requiere el "Pedido de Venta" para eliminar.')
  const query = `DELETE FROM ${TABLE} WHERE ${FIELDS.pedido_venta} = @pedido_venta`
  await ejecutarEscritura(query, { pedido_venta: String(pedido_venta) })
  return { message: 'Registro eliminado exitosamente' }
}

// --- HANDLER PRINCIPAL ---

export default async function (req, res) {
  // Configuración de cabeceras CORS
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Content-Type', 'application/json; charset=utf-8')

  if (req.method === 'OPTIONS') {
    res.statusCode = 200
    return res.end()
  }

  try {
    const url = new URL(req.url, 'http://localhost')
    const query = Object.fromEntries(url.searchParams.entries())

    // Lectura del cuerpo para peticiones POST, PUT y DELETE
    let body = {}
    if (['POST', 'PUT', 'DELETE'].includes(req.method)) {
      if (req.body != null) {
        body = typeof req.body === 'string' || Buffer.isBuffer(req.body) ? JSON.parse(req.body.toString()) : req.body
      } else {
        const buffers = []
        for await (const chunk of req) {
          buffers.push(chunk)
        }
        const dataString = Buffer.concat(buffers).toString()
        if (dataString) {
          body = JSON.parse(dataString)
        }
      }
    }

    let data

    if (req.method === 'GET') {
      const filters = filtrosDesdeQuery(query)
      if (query.action === 'opciones') {
        data = await buscarOpciones(query.field, filters, query.search || '', query.limit)
      } else if (query.action === 'registros') {
        data = await obtenerRegistros(filters, query.limit)
      } else if (!query.action || query.action === 'estadisticas') {
        data = await obtenerEstadisticas(filters)
      } else {
        res.statusCode = 400
        return res.end(JSON.stringify({ success: false, error: 'Acción no válida' }))
      }
    } else if (req.method === 'POST') {
      data = await crearRegistro(body)
    } else if (req.method === 'PUT') {
      const id = query.pedido_venta || body.pedido_venta
      data = await actualizarRegistro(id, body)
    } else if (req.method === 'DELETE') {
      const id = query.pedido_venta || body.pedido_venta
      data = await eliminarRegistro(id)
    } else {
      res.statusCode = 405
      return res.end(JSON.stringify({ success: false, error: 'Método HTTP no permitido' }))
    }

    res.statusCode = 200
    return res.end(JSON.stringify({ success: true, data }))
  } catch (error) {
    console.error('❌ Error al procesar solicitud en BigQuery:', error)
    res.statusCode = 500
    return res.end(JSON.stringify({ success: false, error: error.message }))
  }
}
