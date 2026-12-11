'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { aplicar } = require('./inventario');

function vacio() {
  return { productos: [], movimientos: [] };
}

test('recalcula un inventario anterior y registra devoluciones y ajustes con usuario', () => {
  const anterior = { productos: [{ id: '1', nombre: 'Cable', stock: 2, valor: 2000 }],
    movimientos: [{ fecha: '2026-12-05', tipo: 'compra', producto: '1', cantidad: 2, costo: 2000, ingreso: 0 }] };
  const venta = { accion: 'movimiento', tipo: 'venta', producto: '1', cantidad: 2, precio: 1500 };
  aplicar(anterior, venta, 'mostrador', false, new Date('2026-12-07T03:00:00Z'));
  assert.equal(anterior.movimientos[1].fecha, '2026-12-06');
  assert.equal(anterior.movimientos[1].actor, 'mostrador');
  assert.equal(anterior.productos[0].stock, 0);
  const devolucion = { accion: 'devolucion', indice: 1, cantidad: 1 };
  assert.throws(() => aplicar(structuredClone(anterior), devolucion, 'mostrador', false), { estado: 403 });
  aplicar(anterior, devolucion, 'propietario', true);
  assert.equal(anterior.movimientos[2].ingreso, 1500);
  assert.equal(anterior.productos[0].valor, 1000);
  assert.throws(() => aplicar(structuredClone(anterior), { ...devolucion, cantidad: 2 }, 'propietario', true),
    /supera las unidades/);
  aplicar(anterior, { accion: 'ajuste', producto: '1', stock: 2, motivo: 'Conteo', precio: 500 }, 'propietario', true);
  assert.equal(anterior.productos[0].valor, 1500);
  assert.equal(anterior.auditoria.at(-1).actor, 'propietario');
  aplicar(anterior, { accion: 'devolucion', indice: 0, cantidad: 1 }, 'propietario', true);
  assert.equal(anterior.productos[0].valor, 750);
  assert.equal(anterior.productos[0].stock, 1);
});

test('rechaza corregir una compra si deja un movimiento histórico sin unidades', () => {
  const datos = vacio();
  aplicar(datos, { accion: 'movimiento', tipo: 'compra', producto: '', nombre: 'Cable',
    cantidad: 2, precio: 100 }, 'admin', true);
  const producto = datos.productos[0].id;
  aplicar(datos, { accion: 'movimiento', tipo: 'venta', producto, cantidad: 2, precio: 200 }, 'admin', true);
  assert.throws(() => aplicar(structuredClone(datos), { accion: 'editarCompra', indice: 0, producto,
    cantidad: 1, precio: 100 }, 'admin', true), /existencias insuficientes/);
});

test('importa un catálogo con costo inicial y valida identificadores duplicados', () => {
  const datos = vacio();
  const fila = { nombre: 'Cable', original: 'OEM-001', compatibilidad: 'Suzuki GN 125',
    ubicacion: 'A-2', minimo: 1, stock: 2, precio: 1600 };
  aplicar(datos, { accion: 'importar', filas: [fila] }, 'admin', true);
  assert.equal(datos.productos[0].valor, 3200);
  assert.equal(datos.productos[0].codigo, 'REP-0001');
  assert.equal(datos.productos[0].ubicacion, 'A-2');
  assert.throws(() => aplicar(structuredClone(datos), { accion: 'importar',
    filas: [{ ...fila, nombre: 'Cable alternativo', original: 'oem-001' }] }, 'admin', true), /código original/);
});

test('las dos páginas usan el mismo script y admiten CSV de Excel entrecomillado', () => {
  const html = fs.readFileSync('index.html', 'utf8');
  assert.equal(html, fs.readFileSync('inventario.html', 'utf8'));
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  new vm.Script(script);
  const fuente = script.slice(script.indexOf('function leerCsv('), script.indexOf('async function importarCatalogo('));
  const leerCsv = vm.runInNewContext(fuente + '\nleerCsv');
  assert.equal(JSON.stringify(leerCsv('\uFEFFnombre;costo\r\n"Cable; 12""";"2,50"')),
    JSON.stringify([['nombre', 'costo'], ['Cable; 12"', '2,50']]));
  assert.throws(() => leerCsv('nombre,costo\n"Cable,3.00'), /campo sin cerrar/);
});

test('interpreta una factura SIAT con subtotales exactos y detecta una diferencia con el total', () => {
  const html = fs.readFileSync('index.html', 'utf8');
  const fuente = html.slice(html.indexOf('function leerFacturaXml('), html.indexOf('async function importarFacturaXml('));
  const nodo = (localName, textContent, children = []) => ({ localName, textContent, children });
  const grupo = (nombre, valores) => nodo(nombre, '', Object.entries(valores).map(([clave, valor]) => nodo(clave, valor)));
  const cabecera = grupo('cabecera', {
    razonSocialEmisor: 'Importadora', nitEmisor: '102030', numeroFactura: '0042', cuf: 'ABC',
    fechaEmision: '2026-01-01T10:31:00', codigoDocumentoSector: '1', codigoMoneda: '1', montoTotal: '7.49'
  });
  const detalle = grupo('detalle', { descripcion: 'Cable', codigoProducto: 'C1', cantidad: '3.00', subTotal: '7.49' });
  const documento = { documentElement: nodo('factura', '', [cabecera, detalle]), querySelector: () => null };
  const leerFacturaXml = vm.runInNewContext(fuente + '\nleerFacturaXml', {
    DOMParser: class { parseFromString() { return documento; } },
    precioCentavos: valor => Math.round(Number(valor) * 100)
  });
  const factura = leerFacturaXml('');
  assert.equal(factura.fecha, '2026-01-01');
  assert.equal(factura.lineas[0].cantidad, 3);
  assert.equal(factura.lineas[0].subtotal, 749);
  cabecera.children.find(campo => campo.localName === 'montoTotal').textContent = '7.48';
  assert.throws(() => leerFacturaXml(''), /total del XML difiere/);
});

test('la API protege el acceso, evita ventas concurrentes y guarda facturas completas una sola vez', async () => {
  let atender;
  let fila;
  let fallarServidor;
  class Pool {
    on() {}
    async query(sql, valores) {
      if (sql.startsWith('SELECT datos, version')) return { rows: fila ? [structuredClone(fila)] : [] };
      if (sql.startsWith('INSERT')) {
        if (fila) return { rows: [] };
        fila = { datos: JSON.parse(valores[0]), version: 1 };
      } else if (sql.startsWith('UPDATE')) {
        if (valores[1] !== fila.version) return { rows: [] };
        fila = { datos: JSON.parse(valores[0]), version: fila.version + 1 };
      } else {
        return { rows: [] };
      }
      return { rows: [{ version: fila.version }] };
    }
  }
  await new Promise((resolve, reject) => {
    fallarServidor = reject;
    vm.runInNewContext(fs.readFileSync('server.js', 'utf8'), {
      console: { log() {}, error(...mensajes) { fallarServidor(new Error(mensajes.join(' '))); } },
      URL, Buffer, __dirname,
      process: { env: { DATABASE_URL: 'simulada', INVENTARIO_USUARIOS: JSON.stringify({
        admin: { clave: 'clave-de-prueba-admin', rol: 'admin' },
        operador: { clave: 'clave-de-prueba-operador', rol: 'operador' }
      }) } },
      require(nombre) {
        if (nombre === 'pg') return { Pool };
        if (nombre === 'node:http') return { createServer(fn) {
          atender = fn;
          return { listen(_puerto, _host, callback) { callback(); resolve(); } };
        } };
        return require(nombre);
      }
    });
  });
  async function peticion(entrada, usuario = 'admin', ruta = '/api/inventario') {
    const headers = { 'content-type': 'application/json' };
    if (usuario) headers.authorization = 'Basic ' + Buffer.from(usuario + ':clave-de-prueba-' + usuario).toString('base64');
    const res = { setHeader() {}, writeHead(codigo) { this.codigo = codigo; },
      end(cuerpo) { this.datos = JSON.parse(cuerpo); } };
    await atender({ method: entrada ? 'POST' : 'GET', url: ruta, headers,
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(entrada)); } }, res);
    return res;
  }
  assert.equal((await peticion(undefined, null)).codigo, 401);
  assert.equal((await peticion(undefined, null, '/healthz')).codigo, 200);
  assert.equal((await peticion(undefined, 'operador', '/api/auditoria')).codigo, 403);
  const compra = await peticion({ accion: 'movimiento', tipo: 'compra', producto: '', nombre: 'Cable',
    cantidad: 1, precio: 100, version: 0 });
  assert.equal(compra.codigo, 200);
  const venta = { accion: 'movimiento', tipo: 'venta', producto: compra.datos.datos.productos[0].id,
    cantidad: 1, precio: 140, version: 1 };
  const ventas = await Promise.all([peticion(venta, 'operador'), peticion(venta)]);
  assert.deepEqual(ventas.map(res => res.codigo).sort(), [200, 409]);
  assert.equal(fila.datos.productos[0].stock, 0);
  assert.equal(fila.datos.movimientos.length, 2);
  const salida = await peticion({ ...venta, version: 2 });
  assert.equal(salida.codigo, 400);
  assert.equal(fila.version, 2);

  const factura = {
    accion: 'facturaCompra', version: 2, proveedor: 'Importadora', numero: '0042',
    nit: '102030', fecha: '2026-01-01',
    lineas: [
      { producto: '', nombre: 'Cable', cantidad: 3, subtotal: 299 },
      { producto: '', nombre: 'Filtro', cantidad: 2, subtotal: 450 }
    ]
  };
  const invalida = structuredClone(factura);
  invalida.lineas[1].cantidad = 0;
  assert.equal((await peticion(invalida, 'operador')).codigo, 400);
  assert.equal(fila.version, 2);
  assert.equal(fila.datos.productos.length, 1);
  assert.equal(fila.datos.productos[0].stock, 0);
  const guardada = await peticion(factura, 'operador');
  assert.equal(guardada.codigo, 200);
  assert.equal(fila.datos.facturas[0].total, 749);
  assert.deepEqual(fila.datos.productos.map(p => [p.nombre, p.stock, p.valor]), [
    ['Cable', 3, 299], ['Filtro', 2, 450]
  ]);
  assert.equal(fila.datos.movimientos[2].factura, fila.datos.facturas[0].id);
  assert.equal(fila.datos.movimientos[3].factura, fila.datos.facturas[0].id);
  const repetida = await peticion({ ...factura, version: 3, numero: '42' });
  assert.equal(repetida.codigo, 400);
  assert.match(repetida.datos.error, /ya está registrada/);
  assert.equal(fila.version, 3);

  const vaciar = { accion: 'vaciarInventario', confirmacion: 'VACIAR', version: 3 };
  assert.equal((await peticion(vaciar, 'operador')).codigo, 403);
  assert.equal((await peticion({ ...vaciar, confirmacion: '' })).codigo, 400);
  assert.equal((await peticion({ ...vaciar, version: 2 })).codigo, 409);
  assert.equal(fila.datos.facturas.length, 1);
  assert.equal((await peticion(vaciar)).codigo, 200);
  assert.deepEqual(fila.datos, { productos: [], movimientos: [], facturas: [], auditoria: [] });
  assert.equal(fila.version, 4);
  assert.equal((await peticion(vaciar)).codigo, 409);

  const nueva = await peticion({ ...factura, version: 4 });
  assert.equal(nueva.codigo, 200);
  assert.deepEqual(fila.datos.productos.map(p => p.codigo), ['REP-0001', 'REP-0002']);
});
