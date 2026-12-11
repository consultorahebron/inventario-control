'use strict';

const { randomUUID } = require('node:crypto');
const fechaLocal = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/La_Paz', year: 'numeric', month: '2-digit', day: '2-digit'
});
const salidas = ['venta', 'merma', 'uso', 'devolucionCompra', 'ajusteSalida'];

function entero(valor, nombre, minimo = 0, maximo = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(valor) || valor < minimo || valor > maximo) {
    throw new Error(nombre + ' fuera del rango permitido.');
  }
  return valor;
}

function texto(valor = '', maximo = 100) {
  if (typeof valor !== 'string' || valor.trim().length > maximo) throw new Error('Texto no válido.');
  return valor.trim();
}

function normalizar(valor) {
  return valor.normalize('NFKC').toLowerCase();
}

function preparar(datos) {
  let numero = datos.productos.reduce((maximo, producto) => {
    const codigo = /^REP-(\d+)$/.exec(producto.codigo);
    return codigo ? Math.max(maximo, Number(codigo[1])) : maximo;
  }, 0);
  for (const producto of datos.productos) {
    if (!producto.codigo) producto.codigo = 'REP-' + String(++numero).padStart(4, '0');
  }
  return datos;
}

function campos(datos, entrada, id) {
  const nombre = texto(entrada.nombre);
  const original = texto(entrada.original);
  if (!nombre) throw new Error('Escribe el nombre del producto.');
  if (datos.productos.some(p => p.id !== id && normalizar(p.nombre) === normalizar(nombre))) {
    throw new Error('Ya existe un producto con ese nombre.');
  }
  if (original && datos.productos.some(p => p.id !== id && normalizar(p.original ?? '') === normalizar(original))) {
    throw new Error('Ya existe un producto con ese código original.');
  }
  return {
    nombre, original, compatibilidad: texto(entrada.compatibilidad, 250),
    ubicacion: texto(entrada.ubicacion), minimo: entero(entrada.minimo ?? 0, 'Stock mínimo', 0, 1000000000)
  };
}

function nuevoProducto(datos, entrada) {
  const producto = { ...campos(datos, entrada), id: randomUUID(), stock: 0, valor: 0 };
  datos.productos.push(producto);
  return producto;
}

function recalcular(producto, movimientos) {
  let stock = producto.saldoInicial ?? 0;
  let valor = 0;
  const devueltas = new Map();
  for (const [indice, m] of movimientos.entries()) {
    if (m.producto !== producto.id) continue;
    if (m.tipo === 'compra' || m.tipo === 'ajusteEntrada') {
      stock = entero(stock + m.cantidad, 'Existencias');
      valor = entero(valor + m.costo, 'Valor del inventario');
      continue;
    }
    if (m.tipo === 'devolucionVenta' || m.tipo === 'devolucionCompra') {
      const original = movimientos[m.referencia];
      const tipoOriginal = m.tipo === 'devolucionVenta' ? 'venta' : 'compra';
      const anterior = devueltas.get(m.referencia) ?? 0;
      if (m.referencia >= indice || original?.producto !== producto.id
        || original.tipo !== tipoOriginal || anterior + m.cantidad > original.cantidad) {
        throw new Error('La devolución supera las unidades del movimiento original.');
      }
      devueltas.set(m.referencia, anterior + m.cantidad);
      if (m.tipo === 'devolucionVenta') {
        const proporcion = monto => Math.round(monto * ((anterior + m.cantidad) / original.cantidad))
          - Math.round(monto * (anterior / original.cantidad));
        m.ingreso = proporcion(original.ingreso);
        m.costo = proporcion(original.costo);
        stock = entero(stock + m.cantidad, 'Existencias');
        valor = entero(valor + m.costo, 'Valor del inventario');
        continue;
      }
    }
    if (!salidas.includes(m.tipo) || m.cantidad > stock) {
      throw new Error('El movimiento dejaría existencias insuficientes para ' + producto.nombre + '.');
    }
    m.costo = m.cantidad === stock ? valor : Math.round(valor / stock * m.cantidad);
    stock -= m.cantidad;
    valor -= m.costo;
  }
  Object.assign(producto, { stock, valor });
}

function aplicar(datos, entrada, actor, administrador, ahora = new Date()) {
  const { accion } = entrada;
  const fecha = fechaLocal.format(ahora);
  const registro = { fecha: ahora.toISOString(), actor, accion };
  const productoPorId = id => {
    const producto = datos.productos.find(p => p.id === id);
    if (!producto) throw new Error('No se encontró el producto.');
    return producto;
  };
  const cantidad = valor => entero(valor, 'Unidades', 1, 1000000000);
  const costo = (unidades, precio) => entero(unidades * entero(precio, 'Precio unitario', 0, 100000000), 'Importe');
  const registrar = movimiento => {
    datos.movimientos.push({ fecha, actor, ingreso: 0, costo: 0, ...movimiento });
    registro.indice = datos.movimientos.length - 1;
  };

  if (!['movimiento', 'facturaCompra'].includes(accion) && !administrador) {
    throw Object.assign(new Error('Esta operación requiere permisos de administrador.'), { estado: 403 });
  }
  switch (accion) {
    case 'vaciarInventario':
      if (entrada.confirmacion !== 'VACIAR') throw new Error('Escribe VACIAR para confirmar el borrado.');
      return { productos: [], movimientos: [], facturas: [], auditoria: [] };
    case 'movimiento': {
      const { tipo } = entrada;
      if (!['compra', 'venta', 'merma', 'uso'].includes(tipo)) throw new Error('Movimiento desconocido.');
      const unidades = cantidad(entrada.cantidad);
      const producto = tipo === 'compra' && entrada.producto === ''
        ? nuevoProducto(datos, entrada) : productoPorId(entrada.producto);
      registrar({
        producto: producto.id, tipo, cantidad: unidades,
        costo: tipo === 'compra' ? costo(unidades, entrada.precio) : 0,
        ingreso: tipo === 'venta' ? costo(unidades, entrada.precio) : 0
      });
      recalcular(producto, datos.movimientos);
      break;
    }
    case 'facturaCompra': {
      const proveedor = texto(entrada.proveedor, 200);
      const numero = texto(entrada.numero, 60);
      const nit = texto(entrada.nit, 30);
      const cuf = texto(entrada.cuf, 120);
      const fechaFactura = texto(entrada.fecha, 10);
      const calendario = new Date(fechaFactura + 'T00:00:00Z');
      if (!proveedor || !numero || (nit && !/^\d+$/.test(nit))) {
        throw new Error('Indica el proveedor, el número de factura y un NIT válido si corresponde.');
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(fechaFactura) || !Number.isFinite(calendario.valueOf())
        || calendario.toISOString().slice(0, 10) !== fechaFactura || fechaFactura > fecha) {
        throw new Error('Indica una fecha de factura válida que no sea posterior a hoy.');
      }
      if (!Array.isArray(entrada.lineas) || !entrada.lineas.length || entrada.lineas.length > 500) {
        throw new Error('La factura debe tener entre 1 y 500 productos.');
      }
      const facturas = datos.facturas ??= [];
      const numeroClave = valor => normalizar(valor).replace(/^0+(?=\d+$)/, '');
      if (facturas.some(f => {
        if (cuf && f.cuf) return normalizar(cuf) === normalizar(f.cuf);
        const mismoProveedor = nit && f.nit ? nit === f.nit : normalizar(proveedor) === normalizar(f.proveedor);
        return mismoProveedor && numeroClave(numero) === numeroClave(f.numero);
      })) throw new Error('Esta factura ya está registrada.');

      const factura = { id: randomUUID(), proveedor, numero, nit, cuf, fecha: fechaFactura, actor, total: 0 };
      const afectados = new Set();
      registro.primerMovimiento = datos.movimientos.length;
      for (const [indice, linea] of entrada.lineas.entries()) {
        try {
          const unidades = cantidad(linea.cantidad);
          const subtotal = entero(linea.subtotal, 'Subtotal');
          let producto;
          if (linea.producto === '') {
            const nombre = texto(linea.nombre);
            producto = datos.productos.find(p => normalizar(p.nombre) === normalizar(nombre))
              ?? nuevoProducto(datos, { nombre });
          } else {
            producto = productoPorId(linea.producto);
          }
          registrar({ tipo: 'compra', producto: producto.id, cantidad: unidades, costo: subtotal,
            fecha: fechaFactura, factura: factura.id, codigoProveedor: texto(linea.codigoProveedor) });
          factura.total = entero(factura.total + subtotal, 'Total de la factura');
          afectados.add(producto);
        } catch (error) {
          throw new Error('Línea ' + (indice + 1) + '. ' + error.message);
        }
      }
      for (const producto of afectados) recalcular(producto, datos.movimientos);
      facturas.push(factura);
      registro.factura = factura.id;
      break;
    }
    case 'producto': {
      const producto = productoPorId(entrada.producto);
      registro.anterior = { ...producto };
      Object.assign(producto, campos(datos, entrada, producto.id));
      registro.producto = producto.id;
      break;
    }
    case 'editarCompra': {
      const compra = datos.movimientos[entero(entrada.indice, 'Movimiento')];
      if (compra?.tipo !== 'compra') throw new Error('No se encontró la compra.');
      if (compra.factura) throw new Error('La compra pertenece a una factura registrada.');
      if (datos.movimientos.some(m => m.tipo === 'devolucionCompra' && m.referencia === entrada.indice)) {
        throw new Error('La compra tiene devoluciones registradas.');
      }
      const anterior = productoPorId(compra.producto);
      const producto = productoPorId(entrada.producto);
      const unidades = cantidad(entrada.cantidad);
      registro.indice = entrada.indice;
      registro.anterior = { ...compra };
      Object.assign(compra, { producto: producto.id, cantidad: unidades, costo: costo(unidades, entrada.precio) });
      recalcular(anterior, datos.movimientos);
      if (producto !== anterior) recalcular(producto, datos.movimientos);
      break;
    }
    case 'devolucion': {
      const referencia = entero(entrada.indice, 'Movimiento');
      const original = datos.movimientos[referencia];
      if (!['venta', 'compra'].includes(original?.tipo)) throw new Error('Selecciona una compra o venta.');
      const producto = productoPorId(original.producto);
      registrar({ producto: producto.id, tipo: original.tipo === 'venta' ? 'devolucionVenta' : 'devolucionCompra',
        cantidad: cantidad(entrada.cantidad), referencia });
      recalcular(producto, datos.movimientos);
      break;
    }
    case 'ajuste': {
      const producto = productoPorId(entrada.producto);
      const motivo = texto(entrada.motivo, 250);
      if (!motivo) throw new Error('Indica el motivo del ajuste.');
      const diferencia = entero(entrada.stock, 'Existencias', 0, 1000000000) - producto.stock;
      if (!diferencia) throw new Error('La cantidad indicada coincide con las existencias actuales.');
      const unidades = Math.abs(diferencia);
      registrar({ producto: producto.id, cantidad: unidades, motivo,
        tipo: diferencia > 0 ? 'ajusteEntrada' : 'ajusteSalida',
        costo: diferencia > 0 ? costo(unidades, entrada.precio) : 0 });
      recalcular(producto, datos.movimientos);
      break;
    }
    case 'importar': {
      if (!Array.isArray(entrada.filas) || !entrada.filas.length || entrada.filas.length > 5000) {
        throw new Error('Importa entre 1 y 5.000 productos por archivo.');
      }
      const primerMovimiento = datos.movimientos.length;
      for (const [indice, fila] of entrada.filas.entries()) {
        try {
          const producto = nuevoProducto(datos, fila);
          const unidades = entero(fila.stock, 'Existencias iniciales', 0, 1000000000);
          if (unidades) {
            registrar({ producto: producto.id, cantidad: unidades, tipo: 'ajusteEntrada',
              motivo: 'Carga inicial por CSV', costo: costo(unidades, fila.precio) });
            producto.stock = unidades;
            producto.valor = datos.movimientos.at(-1).costo;
          }
        } catch (error) {
          throw new Error('Fila de datos ' + (indice + 1) + '. ' + error.message);
        }
      }
      if (registro.indice !== undefined) registro.primerMovimiento = primerMovimiento;
      registro.cantidad = entrada.filas.length;
      break;
    }
    default:
      throw new Error('Acción desconocida.');
  }
  (datos.auditoria ??= []).push(registro);
  return preparar(datos);
}

module.exports = { aplicar, preparar };
