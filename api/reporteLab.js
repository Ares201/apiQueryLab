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
  fecha_ingreso: '`Fecha de Ingreso de Cisterna`',
  generador: '`Generador`',
  producto_cliente: '`Nombre Producto Cliente`',
  transportista: '`Transportista`',
  tratamiento: '`Tratamiento Propuesto-_Nombre Tratamiento_`',
  ubicacion: '`Ubicación`',
  pedido_venta: '`Pedido de Venta`',
  tipo: '`Tipo`',
  fecha_muestra: '`Fecha de Ingreso de Muestra`'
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
    if (field === excludedField || !FIELDS[field]) return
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
  if (!FIELDS[field]) throw new Error('Filtro no válido')
  const column = FIELDS[field]
  const where = construirWhere(filters, field)
  const clauses = [...where.clauses, `${column} IS NOT NULL`, `TRIM(CAST(${column} AS STRING)) != ''`]
  const params = { ...where.params }
  if (search.trim()) {
    clauses.push(`${normalizarSql(column)} LIKE CONCAT('%', ${normalizarSql('@search')}, '%')`)
    params.search = search.trim()
  }
  const safeLimit = Math.min(Math.max(Number(limit) || 30, 1), 50)
  const query = `
    SELECT ARRAY_AGG(TRIM(CAST(${column} AS STRING)) ORDER BY TRIM(CAST(${column} AS STRING)) LIMIT 1)[OFFSET(0)] AS valor
    FROM ${TABLE}
    WHERE ${clauses.join(' AND ')}
    GROUP BY ${normalizarSql(column)}
    ORDER BY valor
    LIMIT ${safeLimit}
  `
  return (await consultar(query, params)).map(row => row.valor).filter(Boolean)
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
      ARRAY_AGG(TRIM(CAST(${ubicacion} AS STRING)) ORDER BY TRIM(CAST(${ubicacion} AS STRING)) LIMIT 1)[OFFSET(0)] AS ubicacion,
      COUNT(*) AS cantidad
    FROM ${TABLE}
    WHERE ${clauses.join(' AND ')}
    GROUP BY ${fecha}, ${normalizarSql(ubicacion)}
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
  const safeLimit = Math.min(Math.max(Number(limit) || 200, 1), 1000)

  const query = `
    SELECT
      CAST(${FIELDS.fecha_ingreso} AS STRING) AS fecha_ingreso,
      CAST(${FIELDS.pedido_venta} AS STRING) AS pedido_venta,
      CAST(${FIELDS.ubicacion} AS STRING) AS ubicacion,
      CAST(${FIELDS.tratamiento} AS STRING) AS tratamiento,
      CAST(${FIELDS.tipo} AS STRING) AS tipo,
      CAST(${FIELDS.fecha_muestra} AS STRING) AS fecha_muestra,
      CAST(${FIELDS.generador} AS STRING) AS generador,
      CAST(${FIELDS.producto_cliente} AS STRING) AS producto_cliente,
      CAST(${FIELDS.transportista} AS STRING) AS transportista
    FROM ${TABLE}
    ${where.clauses.length ? `WHERE ${where.clauses.join(' AND ')}` : ''}
    ORDER BY ${FIELDS.fecha_ingreso} DESC
    LIMIT ${safeLimit}
  `

  return await consultar(query, where.params)
}

// --- ESCRITURA Y MODIFICACIÓN ---

export async function crearRegistro(datos) {
  const query = `
    INSERT INTO ${TABLE} (
      ${FIELDS.fecha_ingreso},
      ${FIELDS.generador},
      ${FIELDS.producto_cliente},
      ${FIELDS.transportista},
      ${FIELDS.tratamiento},
      ${FIELDS.ubicacion},
      ${FIELDS.pedido_venta},
      ${FIELDS.tipo},
      ${FIELDS.fecha_muestra}
    ) VALUES (
      @fecha_ingreso,
      @generador,
      @producto_cliente,
      @transportista,
      @tratamiento,
      @ubicacion,
      @pedido_venta,
      @tipo,
      @fecha_muestra
    )
  `
  const params = {
    fecha_ingreso: datos.fecha_ingreso || null,
    generador: datos.generador || '',
    producto_cliente: datos.producto_cliente || '',
    transportista: datos.transportista || '',
    tratamiento: datos.tratamiento || '',
    ubicacion: datos.ubicacion || '',
    pedido_venta: datos.pedido_venta || '',
    tipo: datos.tipo || '',
    fecha_muestra: datos.fecha_muestra || null
  }

  await bigquery.query({ query, params })
  cache.clear() // Limpiar caché tras mutación
  return { message: 'Registro creado exitosamente' }
}

export async function actualizarRegistro(pedido_venta, datos) {
  if (!pedido_venta) throw new Error('Se requiere el "Pedido de Venta" para actualizar.')

  const query = `
    UPDATE ${TABLE}
    SET
      ${FIELDS.generador} = @generador,
      ${FIELDS.producto_cliente} = @producto_cliente,
      ${FIELDS.transportista} = @transportista,
      ${FIELDS.tratamiento} = @tratamiento,
      ${FIELDS.ubicacion} = @ubicacion,
      ${FIELDS.tipo} = @tipo
    WHERE ${FIELDS.pedido_venta} = @pedido_venta
  `
  const params = {
    pedido_venta,
    generador: datos.generador || '',
    producto_cliente: datos.producto_cliente || '',
    transportista: datos.transportista || '',
    tratamiento: datos.tratamiento || '',
    ubicacion: datos.ubicacion || '',
    tipo: datos.tipo || ''
  }

  await bigquery.query({ query, params })
  cache.clear() // Limpiar caché tras mutación
  return { message: 'Registro actualizado exitosamente' }
}

export async function eliminarRegistro(pedido_venta) {
  if (!pedido_venta) throw new Error('Se requiere el "Pedido de Venta" para eliminar.')

  const query = `
    DELETE FROM ${TABLE}
    WHERE ${FIELDS.pedido_venta} = @pedido_venta
  `
  const params = { pedido_venta }

  await bigquery.query({ query, params })
  cache.clear() // Limpiar caché tras mutación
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
      const buffers = []
      for await (const chunk of req) {
        buffers.push(chunk)
      }
      const dataString = Buffer.concat(buffers).toString()
      if (dataString) {
        body = JSON.parse(dataString)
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