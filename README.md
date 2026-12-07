# Control de inventario

## Instalar para una tienda

Usa Node.js 22 o superior, ejecuta `npm ci` y configura las variables de entorno antes de ejecutar `npm start`.

| Variable | Valor |
| --- | --- |
| `DATABASE_URL` | URL de PostgreSQL con TLS para esta tienda. |
| `INVENTARIO_USUARIOS` | Objeto JSON de usuarios. Cada usuario tiene `clave` y `rol`. Debe haber al menos un `admin`. Usa claves únicas de al menos 16 caracteres. |

Ejemplo de estructura para `INVENTARIO_USUARIOS`. Reemplaza ambas claves con contraseñas privadas antes de usarlo.

```json
{"propietario":{"clave":"REEMPLAZAR_CLAVE_ADMIN","rol":"admin"},"mostrador":{"clave":"REEMPLAZAR_CLAVE_OPERADOR","rol":"operador"}}
```

En desarrollo guarda las variables en `.env` y entra a `http://127.0.0.1:3000`. En Render configura esas variables en **Environment** del Web Service y usa su URL HTTPS. El navegador pedirá usuario y contraseña. Al cambiar de cuenta en el mismo navegador, abre una ventana privada nueva o cierra la sesión de navegación privada anterior.

Cada tienda requiere su propio Web Service, base PostgreSQL y cuentas. Puedes dar una cuenta de operador a cada persona que atienda el mostrador. El operador registra compras y salidas. El administrador también modifica productos y compras, carga el catálogo, registra devoluciones y ajustes, y descarga la auditoría.

## Actualizar una instalación existente

1. Haz un respaldo de la base y prueba restaurarlo en una base aparte.
2. Rota la contraseña de PostgreSQL si fue compartida y actualiza `DATABASE_URL` en Render y en tu configuración local.
3. Configura `INVENTARIO_USUARIOS` y despliega el código nuevo en el Web Service. Usa `npm ci` para compilar, `npm start` para arrancar y `/healthz` para la comprobación de estado.
4. Verifica que los productos y movimientos anteriores estén presentes. La actualización conserva la tabla `inventario_estado`. Las operaciones antiguas siguen visibles con usuario desconocido. Las instalaciones con una base vacía empiezan con el catálogo vacío.

## Catálogo, devoluciones y stock

En **Compras → Añadir factura de compra**, registra el proveedor, el número, la fecha y las líneas de producto. También puedes importar un XML SIAT de compra y venta en bolivianos con unidades enteras. Revisa el borrador antes de guardar. Usa el código interno para vincular una línea a un producto existente aunque el nombre del proveedor sea diferente. Con el código en blanco, se busca el nombre exacto y, si no existe, se crea el producto. Cada subtotal debe ser el importe neto de la línea en Bs. Si el XML incluye un descuento general y su total difiere de la suma de los subtotales, registra manualmente los importes netos.

Una factura actualiza todo el stock en un solo guardado. Puedes consultarla en **Historial de facturas** y ver sus líneas en **Historial de compras**. Para devolver unidades de una factura, usa **Devolver** en la línea de compra correspondiente.

- En **Saldos**, descarga la plantilla de catálogo y ábrela en Excel. Conserva los encabezados y guarda como CSV UTF-8. Las filas crean productos nuevos. Para cargar existencias iniciales, indica las unidades y su costo unitario en Bs. Si una fila es inválida, se rechaza todo el archivo.
- El ajuste registra la diferencia entre la cantidad contada y la disponible. Para añadir unidades indica su costo unitario. Para retirar unidades se aplica el costo promedio del inventario.
- Una devolución de venta repone las unidades al costo de la venta original y revierte su ingreso en los reportes. Una devolución a proveedor retira unidades al costo promedio vigente. Registra cualquier cobro o reembolso al proveedor en tu contabilidad.
- Los CSV de saldos y movimientos son para consulta. El respaldo completo de PostgreSQL incluye también las versiones de los datos y la auditoría.

## Respaldo y verificación

Configura copias de seguridad programadas en el proveedor de PostgreSQL. Guarda las copias fuera de la base principal y con acceso restringido. El Web Service gratuito del Blueprint sirve para pruebas. Usa alojamiento persistente y una base con recuperación habilitada para tiendas en producción.

Con las herramientas de PostgreSQL instaladas, estos comandos de PowerShell respaldan la tabla y la restauran en una **base de pruebas vacía**. Define `DATABASE_URL` y `INVENTARIO_DB_PRUEBA` en la sesión con las URLs de origen y destino.

```powershell
pg_dump --format=custom --no-owner --no-privileges --table=public.inventario_estado --file=inventario.dump --dbname="$env:DATABASE_URL"
pg_restore --exit-on-error --single-transaction --no-owner --no-privileges --dbname="$env:INVENTARIO_DB_PRUEBA" inventario.dump
```

Inicia una instancia del sistema apuntando a la copia. Compara el número de productos y movimientos, los saldos y un registro de auditoría con el original. Prueba una compra y una salida en esa copia, reinicia el servidor y confirma que los cambios persisten. En una base de pruebas nueva verifica también que dos ventas concurrentes de la última unidad produzcan un solo descuento.
