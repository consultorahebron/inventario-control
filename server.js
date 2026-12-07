'use strict';

const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, timingSafeEqual } = require('node:crypto');
const { Pool } = require('pg');
const { aplicar, preparar } = require('./inventario');

if (!process.env.DATABASE_URL) {
  console.error('Falta configurar DATABASE_URL.');
  process.exit(1);
}

let usuarios;
try {
  const configuracion = JSON.parse(process.env.INVENTARIO_USUARIOS ?? '{}');
  usuarios = new Map(Object.entries(configuracion));
  if (!usuarios.size || ![...usuarios.values()].some(cuenta => cuenta?.rol === 'admin')
    || [...usuarios].some(([nombre, cuenta]) => !/^[a-zA-Z0-9_.-]{1,60}$/.test(nombre)
      || typeof cuenta?.clave !== 'string' || cuenta.clave.length < 16
      || !['admin', 'operador'].includes(cuenta.rol))) throw new Error();
} catch {
  console.error('Configura INVENTARIO_USUARIOS con un administrador y claves de al menos 16 caracteres.');
  process.exit(1);
}

const huella = valor => createHash('sha256').update(valor).digest();

function autenticar(req) {
  const cabecera = req.headers.authorization;
  if (!cabecera?.startsWith('Basic ')) return null;
  const credenciales = Buffer.from(cabecera.slice(6), 'base64').toString('utf8');
  const separador = credenciales.indexOf(':');
  if (separador === -1) return null;
  const nombre = credenciales.slice(0, separador);
  const cuenta = usuarios.get(nombre);
  const valida = timingSafeEqual(huella(credenciales.slice(separador + 1)), huella(cuenta?.clave ?? ''));
  return cuenta && valida ? { nombre, administrador: cuenta.rol === 'admin' } : null;
}

function datosVisibles(datos, cuenta) {
  const { auditoria, ...inventario } = datos;
  return { datos: inventario, administrador: cuenta.administrador, usuario: cuenta.nombre };
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: true },
  connectionTimeoutMillis: 5000
});
pool.on('error', error => console.error('Error de PostgreSQL', error.code || error.name));

function responder(res, estado, valor) {
  res.writeHead(estado, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(valor));
}

const servidor = http.createServer(async (req, res) => {
  try {
    const ruta = new URL(req.url, 'http://localhost').pathname;
    if (req.method === 'GET' && ruta === '/healthz') {
      await pool.query('SELECT 1');
      return responder(res, 200, { ok: true });
    }
    const cuenta = autenticar(req);
    if (!cuenta) {
      res.setHeader('WWW-Authenticate', 'Basic realm="Inventario", charset="UTF-8"');
      return responder(res, 401, { error: 'Inicia sesión para acceder al inventario.' });
    }
    if (req.method === 'GET' && ['/', '/index.html', '/inventario.html'].includes(ruta)) {
      const archivo = ruta === '/inventario.html' ? 'inventario.html' : 'index.html';
      const pagina = await fs.readFile(path.join(__dirname, archivo));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(pagina);
    }
    if (ruta === '/api/auditoria' && req.method === 'GET') {
      if (!cuenta.administrador) return responder(res, 403, { error: 'Acceso reservado al administrador.' });
      const { rows } = await pool.query("SELECT datos->'auditoria' AS auditoria FROM inventario_estado WHERE id = 1");
      return responder(res, 200, rows[0]?.auditoria ?? []);
    }
    if (ruta !== '/api/inventario') return responder(res, 404, { error: 'Ruta desconocida.' });

    if (req.method === 'GET') {
      const { rows } = await pool.query('SELECT datos, version FROM inventario_estado WHERE id = 1');
      const actual = rows[0];
      return responder(res, 200, { ...datosVisibles(preparar(actual?.datos ?? { productos: [], movimientos: [] }), cuenta),
        version: actual?.version ?? 0 });
    }

    if (req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST');
      return responder(res, 405, { error: 'Método no permitido.' });
    }
    if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
      return responder(res, 415, { error: 'Se requiere una solicitud JSON.' });
    }

    const partes = [];
    let bytes = 0;
    for await (const parte of req) {
      bytes += parte.length;
      if (bytes > 10 * 1024 * 1024) {
        return responder(res, 413, { error: 'El inventario supera el tamaño máximo de guardado.' });
      }
      partes.push(parte);
    }
    let cuerpo;
    try {
      cuerpo = JSON.parse(Buffer.concat(partes).toString('utf8'));
    } catch {
      return responder(res, 400, { error: 'El contenido no es JSON válido.' });
    }
    const { version } = cuerpo ?? {};
    if (!Number.isInteger(version) || version < 0 || version >= 2147483647) {
      return responder(res, 400, { error: 'La versión del inventario no es válida.' });
    }

    const actual = (await pool.query('SELECT datos, version FROM inventario_estado WHERE id = 1')).rows[0];
    const conflicto = () => responder(res, 409, {
      error: 'El inventario cambió. Revisa los datos actualizados antes de volver a guardar.'
    });
    if ((actual?.version ?? 0) !== version) return conflicto();
    let datos;
    try {
      datos = aplicar(actual?.datos ?? { productos: [], movimientos: [] }, cuerpo, cuenta.nombre, cuenta.administrador);
    } catch (error) {
      return responder(res, error.estado ?? 400, { error: error.message });
    }
    const json = JSON.stringify(datos);
    const { rows } = version === 0
      ? await pool.query(`INSERT INTO inventario_estado (id, datos, version) VALUES (1, $1, 1)
          ON CONFLICT (id) DO NOTHING RETURNING version`, [json])
      : await pool.query(`UPDATE inventario_estado SET datos = $1, version = version + 1
          WHERE id = 1 AND version = $2 RETURNING version`, [json, version]);
    if (!rows.length) return conflicto();
    return responder(res, 200, { ...datosVisibles(datos, cuenta), version: rows[0].version });
  } catch (error) {
    console.error('Error del servidor', error.code || error.name);
    if (!res.headersSent) responder(res, 500, { error: 'No se pudo acceder al inventario.' });
  }
});

async function iniciar() {
  await pool.query(`CREATE TABLE IF NOT EXISTS inventario_estado (
    id integer PRIMARY KEY CHECK (id = 1),
    datos jsonb NOT NULL,
    version integer NOT NULL
  )`);
  const puerto = Number(process.env.PORT || 3000);
  const host = process.env.HOST || (process.env.RENDER === 'true' ? '0.0.0.0' : '127.0.0.1');
  servidor.listen(puerto, host, () => console.log(`Inventario disponible en http://${host}:${puerto}`));
}

iniciar().catch(async error => {
  console.error('No se pudo iniciar con PostgreSQL', error.code || error.name);
  await pool.end();
  process.exitCode = 1;
});
