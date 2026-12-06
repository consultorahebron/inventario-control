'use strict';

const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Pool } = require('pg');

if (!process.env.DATABASE_URL) {
  console.error('Falta configurar DATABASE_URL.');
  process.exit(1);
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
    if (req.method === 'GET' && ['/', '/index.html', '/inventario.html'].includes(ruta)) {
      const archivo = ruta === '/inventario.html' ? 'inventario.html' : 'index.html';
      const pagina = await fs.readFile(path.join(__dirname, archivo));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(pagina);
    }
    if (ruta !== '/api/inventario') return responder(res, 404, { error: 'Ruta desconocida.' });

    if (req.method === 'GET') {
      const { rows } = await pool.query('SELECT datos, version FROM inventario_estado WHERE id = 1');
      return responder(res, 200, rows[0] ?? { datos: null, version: 0 });
    }

    if (req.method !== 'PUT') {
      res.setHeader('Allow', 'GET, PUT');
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
    const { datos, version } = cuerpo ?? {};
    if (!Array.isArray(datos?.productos) || !Array.isArray(datos?.movimientos)
      || !Number.isInteger(version) || version < 0 || version >= 2147483647) {
      return responder(res, 400, { error: 'El inventario o su versión no son válidos.' });
    }

    const json = JSON.stringify(datos);
    const { rows } = version === 0
      ? await pool.query(`INSERT INTO inventario_estado (id, datos, version) VALUES (1, $1, 1)
          ON CONFLICT (id) DO NOTHING RETURNING version`, [json])
      : await pool.query(`UPDATE inventario_estado SET datos = $1, version = version + 1
          WHERE id = 1 AND version = $2 RETURNING version`, [json, version]);
    if (!rows.length) {
      return responder(res, 409, { error: 'El inventario cambió. Se cargarán los datos actuales. Revisa el cambio e inténtalo de nuevo.' });
    }
    return responder(res, 200, rows[0]);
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
