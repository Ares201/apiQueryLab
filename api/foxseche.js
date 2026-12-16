// FoxSeche: asistente de consulta de kanaySeche (solo lectura).
//
// Este endpoint solo guarda la clave de Gemini, las instrucciones del asistente y
// la definición de sus herramientas. NO lee la base de datos: cuando Gemini pide
// datos, el navegador ejecuta la herramienta con los permisos del usuario
// (utils/foxseche-tools.js) y devuelve el resultado en la siguiente petición.
//
// El mismo archivo se usa en desarrollo (serverMiddleware de Nuxt) y en Vercel
// (apiQueryLab/api/foxseche.js): si lo cambias, copia el archivo en ambos sitios.
//
// Variables de entorno:
//   GEMINI_API_KEY     obligatoria
//   GEMINI_MODEL       opcional (por defecto gemini-flash-lite-latest: el Flash Lite vigente
//                      de Google; rápido, y suficiente para elegir consultas y resumirlas)
//   FOXSECHE_ORIGENES  opcional, orígenes permitidos separados por coma

const MODELO_POR_DEFECTO = 'gemini-flash-lite-latest'
const ESPERA_REINTENTO_MS = 1500
const ORIGENES_POR_DEFECTO = 'https://kanaybd.web.app,https://kanaybd.firebaseapp.com,http://localhost:3000'
const LIMITE_CUERPO = 300 * 1024
const MAX_ENTRADAS = 40
const MAX_TEXTO_USUARIO = 2000
const MAX_COLECCIONES = 20
const SOLICITUDES_POR_MINUTO = 20
const CLAVES_PARTE = ['text', 'functionCall', 'functionResponse', 'thoughtSignature', 'thought']
const FECHA = /^\d{4}-\d{2}-\d{2}$/

const solicitudesPorIp = new Map()

class ErrorSolicitud extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

const textoCorto = (value, max) => String(value ?? '').slice(0, max)

export function validarContexto(contexto = {}) {
  const colecciones = (Array.isArray(contexto.colecciones) ? contexto.colecciones : [])
    .slice(0, MAX_COLECCIONES)
    .filter(item => item && /^[A-Za-z_]{1,40}$/.test(item.id))
    .map(item => ({ id: item.id, nombre: textoCorto(item.nombre, 80), campos: textoCorto(item.campos, 600) }))
  return {
    hoy: FECHA.test(contexto.hoy) ? contexto.hoy : new Date().toISOString().slice(0, 10),
    usuario: textoCorto(contexto.usuario, 80) || 'Usuario',
    colecciones
  }
}

export function construirInstrucciones({ hoy, usuario, colecciones }) {
  const lista = colecciones.length
    ? colecciones.map(item => `- ${item.id} (${item.nombre}): ${item.campos}`).join('\n')
    : '- (el usuario no tiene acceso a ningún módulo de datos)'
  return [
    'Eres FoxSeche, el asistente del sistema web kanaySeche, que gestiona la recepción y el tratamiento de residuos de Kanay.',
    `Hoy es ${hoy}. Estás hablando con ${usuario}.`,
    'Respondes siempre en español, de forma breve y clara.',
    '',
    'Solo puedes CONSULTAR información; no puedes crear, editar ni borrar nada.',
    'Si te piden un cambio, explica en qué módulo del sistema pueden hacerlo.',
    '',
    'Para cualquier dato usa las herramientas consultar_registros (ver registros) o resumir_registros (contar o sumar por un campo).',
    'Nunca inventes datos: si una herramienta no devuelve registros, dilo.',
    'Convierte expresiones como "hoy", "ayer", "esta semana" o "este mes" en fecha_desde y fecha_hasta (formato YYYY-MM-DD). Las semanas empiezan el lunes.',
    'Cuando "total" sea mayor que "mostrando", aclara que solo muestras una parte.',
    'Los pesos están en kilogramos.',
    'Usa viñetas para listas, y **negrita** solo para cifras o nombres clave. No uses tablas.',
    '',
    'Colecciones a las que este usuario tiene acceso (id, nombre y campos):',
    lista
  ].join('\n')
}

export function construirHerramientas(ids) {
  const coleccion = {
    type: 'string',
    enum: ids.length ? ids : ['ninguna'],
    description: 'Id de la colección a consultar.'
  }
  const filtros = {
    coleccion,
    fecha_desde: { type: 'string', description: 'Fecha inicial incluida, formato YYYY-MM-DD.' },
    fecha_hasta: { type: 'string', description: 'Fecha final incluida, formato YYYY-MM-DD.' },
    buscar: { type: 'string', description: 'Palabras a buscar en cualquier campo (cliente, placa, código, residuo...). No distingue mayúsculas ni tildes.' }
  }
  return [{
    functionDeclarations: [
      {
        name: 'consultar_registros',
        description: 'Devuelve registros de una colección, los más recientes primero, filtrados por fecha y texto.',
        parameters: {
          type: 'object',
          properties: { ...filtros, limite: { type: 'integer', description: 'Máximo de registros a devolver (1 a 50, por defecto 20).' } },
          required: ['coleccion']
        }
      },
      {
        name: 'resumir_registros',
        description: 'Cuenta los registros de una colección agrupados por un campo, y suma pesoNeto cuando existe. Úsala para preguntas de "cuántos", totales y rankings.',
        parameters: {
          type: 'object',
          properties: { ...filtros, agrupar_por: { type: 'string', description: 'Campo para agrupar, por ejemplo "cliente.nombre", "transportista", "estado" o "detalle.nombreResiduo".' } },
          required: ['coleccion', 'agrupar_por']
        }
      }
    ]
  }]
}

function limpiarParte(parte) {
  if (!parte || typeof parte !== 'object') return null
  const limpia = {}
  for (const clave of CLAVES_PARTE) if (parte[clave] !== undefined) limpia[clave] = parte[clave]
  return limpia.text !== undefined || limpia.functionCall || limpia.functionResponse ? limpia : null
}

export function validarContents(contents) {
  if (!Array.isArray(contents) || !contents.length || contents.length > MAX_ENTRADAS) {
    throw new ErrorSolicitud(400, 'La conversación está vacía o es demasiado larga.')
  }
  const limpias = contents.map(entrada => {
    if (!entrada || !['user', 'model'].includes(entrada.role) || !Array.isArray(entrada.parts)) {
      throw new ErrorSolicitud(400, 'La conversación tiene un formato no válido.')
    }
    const parts = entrada.parts.map(limpiarParte).filter(Boolean)
    if (!parts.length) throw new ErrorSolicitud(400, 'La conversación tiene un mensaje vacío.')
    if (entrada.role === 'user' && parts.some(parte => typeof parte.text === 'string' && parte.text.length > MAX_TEXTO_USUARIO)) {
      throw new ErrorSolicitud(400, `Cada mensaje puede tener como máximo ${MAX_TEXTO_USUARIO} caracteres.`)
    }
    return { role: entrada.role, parts }
  })
  if (limpias[limpias.length - 1].role !== 'user') throw new ErrorSolicitud(400, 'El último mensaje debe ser del usuario.')
  return limpias
}

function origenesPermitidos() {
  return (process.env.FOXSECHE_ORIGENES || ORIGENES_POR_DEFECTO).split(',').map(item => item.trim()).filter(Boolean)
}

function superaLimite(ip, ahora = Date.now()) {
  const recientes = (solicitudesPorIp.get(ip) || []).filter(momento => ahora - momento < 60000)
  recientes.push(ahora)
  solicitudesPorIp.set(ip, recientes)
  if (solicitudesPorIp.size > 5000) solicitudesPorIp.clear()
  return recientes.length > SOLICITUDES_POR_MINUTO
}

async function leerCuerpo(req) {
  if (req.body != null) {
    if (typeof req.body === 'string' || Buffer.isBuffer(req.body)) return JSON.parse(req.body.toString() || '{}')
    return req.body
  }
  let tamano = 0
  const partes = []
  for await (const chunk of req) {
    tamano += chunk.length
    if (tamano > LIMITE_CUERPO) throw new ErrorSolicitud(413, 'La conversación es demasiado grande.')
    partes.push(chunk)
  }
  const texto = Buffer.concat(partes).toString('utf8')
  return texto ? JSON.parse(texto) : {}
}

function enviar(res, status, payload) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.end(JSON.stringify(payload))
}

async function llamarGemini({ contents, contexto }) {
  const clave = process.env.GEMINI_API_KEY
  if (!clave) throw new ErrorSolicitud(500, 'FoxSeche no está configurado: falta GEMINI_API_KEY en el servidor.')
  const modelo = process.env.GEMINI_MODEL || MODELO_POR_DEFECTO
  const cuerpo = JSON.stringify({
    systemInstruction: { parts: [{ text: construirInstrucciones(contexto) }] },
    contents,
    tools: construirHerramientas(contexto.colecciones.map(item => item.id)),
    generationConfig: { temperature: 0.2 }
  })
  const pedir = () => fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelo)}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': clave },
    body: cuerpo,
    signal: AbortSignal.timeout(45000)
  })
  let respuesta = await pedir()
  // 503 = Gemini saturado; suele ser pasajero, así que se reintenta una vez.
  if (respuesta.status === 503) {
    await new Promise(resolve => setTimeout(resolve, ESPERA_REINTENTO_MS))
    respuesta = await pedir()
  }
  if (!respuesta.ok) {
    // eslint-disable-next-line no-console
    console.error('FoxSeche: Gemini respondió', respuesta.status, (await respuesta.text()).slice(0, 500))
    if (respuesta.status === 429) throw new ErrorSolicitud(429, 'FoxSeche alcanzó el límite de uso de Gemini. Intenta en unos minutos.')
    if (respuesta.status === 503) throw new ErrorSolicitud(503, 'Gemini está saturado en este momento. Intenta de nuevo en unos segundos.')
    throw new ErrorSolicitud(502, 'FoxSeche no pudo responder en este momento.')
  }
  const datos = await respuesta.json()
  const candidato = datos.candidates?.[0]
  const parts = (candidato?.content?.parts || []).map(limpiarParte).filter(Boolean)
  if (!parts.length) {
    const motivo = datos.promptFeedback?.blockReason || candidato?.finishReason || 'sin respuesta'
    throw new ErrorSolicitud(502, `FoxSeche no generó una respuesta (${motivo}). Reformula la pregunta.`)
  }
  return { role: 'model', parts }
}

export default async function foxseche(req, res) {
  const origen = req.headers.origin
  if (origen) {
    if (!origenesPermitidos().includes(origen)) return enviar(res, 403, { message: 'Origen no permitido.' })
    res.setHeader('Access-Control-Allow-Origin', origen)
    res.setHeader('Vary', 'Origin')
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
  }
  if (req.method === 'OPTIONS') {
    res.statusCode = 204
    return res.end()
  }
  if (req.method !== 'POST') return enviar(res, 405, { message: 'Método no permitido.' })

  const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'desconocida').split(',')[0].trim()
  if (superaLimite(ip)) return enviar(res, 429, { message: 'Demasiadas consultas seguidas. Espera un minuto.' })

  try {
    const cuerpo = await leerCuerpo(req)
    const contenido = await llamarGemini({
      contents: validarContents(cuerpo.contents),
      contexto: validarContexto(cuerpo.contexto)
    })
    return enviar(res, 200, { contenido })
  } catch (error) {
    if (error instanceof ErrorSolicitud) return enviar(res, error.status, { message: error.message })
    if (error instanceof SyntaxError) return enviar(res, 400, { message: 'El cuerpo de la solicitud no es JSON válido.' })
    // eslint-disable-next-line no-console
    console.error('FoxSeche:', error)
    const tiempoAgotado = error?.name === 'TimeoutError' || error?.name === 'AbortError'
    return enviar(res, tiempoAgotado ? 504 : 500, { message: tiempoAgotado ? 'Gemini tardó demasiado en responder.' : 'Error interno de FoxSeche.' })
  }
}
