# POLI RUMI — Gestor interno B2C (piloto P0)

*POLI RUMI, by Poli Crochet · Quito · «Piezas que cuentan historias»*

Gestor web interno para celular y computador que conecta **compras → materiales → fabricación → producto terminado → venta → cobro → liquidación**, más gastos, bienes reutilizables y reportes. Está construido a partir del paquete de especificaciones `POLI_RUMI_SPECS_COMPLETAS.md` (v1.0, 29/10/2026): PRD, requisitos RF01–RF30, reglas RB01–RB10, modelo de datos y casos de aceptación QA01–QA28.

Por ahora lo usa solo la propietaria. Los clientes son registros, no tienen acceso.

## Puesta en marcha

Requisitos: Node.js 22.5 o superior (usa el SQLite integrado `node:sqlite`, sin dependencias nativas).

```bash
npm install
npm start                 # http://localhost:3000 — al primer ingreso se crea la cuenta de propietaria
npm test                  # 28 pruebas de aceptación y de API
```

Para ver la aplicación con datos de demostración **sintéticos** (no son precios, costos ni stock reales):

```bash
DB_FILE=data/demo.db npm run seed:demo
DB_FILE=data/demo.db npm start
```

Variables de entorno:

| Variable | Uso |
|---|---|
| `PORT` | Puerto HTTP (por defecto 3000) |
| `DB_FILE` | Archivo SQLite (por defecto `data/poli-rumi.db`) |
| `DATA_DIR` | Carpeta de datos y adjuntos privados (por defecto `data/`) |
| `SETUP_TOKEN` | Si se define, exige este código para crear la cuenta inicial (recomendado al publicar en internet) |
| `COOKIE_SECURE=1` | Marca la cookie de sesión como `Secure` (úsalo detrás de HTTPS) |

**Respaldo:** copia `data/poli-rumi.db` (con la app detenida, o junto con sus archivos `-wal`) y la carpeta `data/files/`. También puedes usar Reportes → Exportar (JSON completo o CSV). El spec pide ensayar la restauración antes del piloto (NFR07, QA25).

**Logo:** coloca el logo original, sin modificar, en `public/img/logo.png`. Mientras no exista, se muestra el nombre en tipografía.

## Arquitectura

```
public/             Interfaz SPA sin build (HTML + módulos JS + CSS), adaptable desde 360 px
src/server.js       API /api/v1: sesión, anti-CSRF, idempotencia, errores estructurados, adjuntos, exportación
src/catalog.js      Artículos, alias, sets versionados, recetas versionadas, parámetros fechados, costos y precios
src/inventory.js    Kardex inmutable, saldos, reservas, traslados, conteos, aperturas
src/purchasing.js   Proveedores, compras, recepciones parciales, devoluciones, bienes
src/production.js   Órdenes, reserva de materiales, avances parciales, merma, costo
src/sales.js        Clientes, cotizaciones, pedidos, personalizados, entregas, cancelaciones, facturas externas
src/money.js        Cobros, aplicaciones, liquidaciones, cuentas, aportes/retiros/transferencias, gastos
src/reports.js      Inicio, indicadores con definiciones, reportes, exportación, importación con vista previa
src/db.js           Esquema SQLite y configuración inicial del negocio
test/               Casos de aceptación QA y pruebas de API
```

Decisiones técnicas tomadas para el piloto (el spec deja abierta la plataforma, D01):

- **Un servicio modular con base transaccional** (SQLite en modo WAL). Cada operación (documento, movimientos, reservas, costo y auditoría) se confirma en una sola transacción `BEGIN IMMEDIATE`, que serializa escrituras. Por eso dos pestañas, o la app y un futuro agente, no pueden reservar la misma última unidad.
- **Decimales exactos.** Importes y cantidades se guardan como enteros en millonésimas (6 decimales internos) y se muestran en USD con 2. La entrada acepta coma decimal.
- **Desconocido es `null`, nunca cero.** El IVA y la comisión arrancan sin configurar: mientras falten, la app no aprueba precios ni cotiza precios fiscales nuevos (QA19).
- **Valoración (D02):** costo promedio ponderado móvil para materiales. Cada avance de fabricación calcula su costo y lo congela en el lote.
- **Salida del producto (D03):** ocurre al confirmar la entrega física o el despacho. La preparación solo mantiene la reserva.
- **Entrega con saldo (D04):** se bloquea por defecto. Se permite con una excepción motivada, configurable con el parámetro `balance_policy`.
- **Descuentos (D10):** siempre manuales y con motivo. Se reparten entre líneas y el residuo de centavos va a la última.

## Cómo se cumplen las reglas clave

| Regla | Implementación |
|---|---|
| RB01: compra ≠ recepción ≠ pago; pedido ≠ entrega ≠ cobro ≠ factura ≠ liquidación | Documentos y estados separados; los estados de cobro, entrega y factura se calculan, no se eligen |
| RB02: cotizar no reserva; confirmar reserva; lo que falta va «por fabricar» | `confirmOrder` reserva lo disponible y marca las líneas faltantes; nunca crea stock ficticio |
| RB03: los materiales se consumen una sola vez | `recordProgress` consume y da entrada al terminado; la entrega solo saca el terminado |
| RB04: el set virtual no tiene saldo | Se expande en componentes al reservar y al entregar; no se permiten sets anidados ni ciclos |
| RB05: snapshots inmutables | Las líneas guardan precio, impuesto, presentación y composición; los movimientos guardan su costo |
| RB06: sin stock negativo | Toda salida valida el disponible dentro de la transacción |
| RB07: parámetros fechados; desconocido = null | Tabla `parameters` con vigencia sin solapamiento, evidencia y aprobador |
| RB08: un PVP por presentación para todos los medios | Un precio aprobado vigente por artículo y presentación; sin recargos ni descuentos por medio de pago |
| RB09: reportado ≠ verificado | El cobro nace «reportado»; verificarlo exige evidencia de cotejo y genera el ingreso en la cuenta |
| RB10: toda corrección deja huella | Kardex inmutable, reversos, conteos con motivo y `audit_events` para cada mutación |

## Trazabilidad de requisitos

| Requisito | Estado | Dónde |
|---|---|---|
| RF01 Inicio con pendientes | ✅ | Inicio: KPIs con período y definición; tarjetas Entregar, Fabricar, Cobros, Liquidaciones, Créditos y Revisar |
| RF02 Catálogo, alias, evidencia | ✅ | SKU único (también en histórico), calidad y aprobación del dato, alias con fuente, archivo sin borrar |
| RF03 Sets y presentaciones | ✅ | Composición versionada; «con bolsa» suma la Bolsa Rumi una sola vez |
| RF04 Versiones de precio | ✅ | Borrador → propuesto → aprobado → retirado; vigencia sin solapamiento; simulación con la fórmula del spec |
| RF05 Compras y proveedores | ✅ | Clasificación por línea, descuentos, impuestos, envío prorrateado, número único por proveedor |
| RF06 Recepciones parciales y devoluciones | ✅ | Recibido ≤ comprado; sin factor de conversión validado no se recibe (QA03); devoluciones ≤ recibido |
| RF07 Bienes reutilizables (P1) | ✅ básico | Alta desde compra o manual, ubicación, baja con motivo; nunca se consumen con ventas |
| RF08 Kardex y ubicaciones | ✅ | Movimientos inmutables y traslados balanceados |
| RF09 Conteos físicos | ✅ | Saldo al corte, diferencia, movimientos posteriores al corte y ajuste con motivo |
| RF10 Reservas | ✅ | Por línea de pedido y por orden de producción, con liberación parcial |
| RF11 Recetas versionadas | ✅ | Rendimiento, minutos, merma; una receta incompleta bloquea la promesa automática |
| RF12–13 Producción y costos | ✅ | Avances parciales, defectuosas a cuarentena, costo congelado por avance |
| RF14 Clientes | ✅ | Datos fiscales enmascarados; mostrarlos requiere una acción explícita y queda auditada |
| RF15–16 Cotización, pedido, personalizados | ✅ | Anticipo del 50 %; sin anticipo verificado no se inicia producción salvo excepción motivada |
| RF17 Entregas parciales | ✅ | Salida idempotente solo por lo entregado; empaques reales; aviso de saldo pendiente |
| RF18 Cobros y anticipos | ✅ | Pagos mixtos, aplicación a varios pedidos, crédito a favor, rechazo y reverso |
| RF19 Liquidaciones | ✅ | Deducciones por tipo; la diferencia queda sin clasificar; conciliar exige cuadre exacto y evidencia |
| RF20 Facturas externas | ✅ | Tipo, número, estado; nunca se marcan emitidas automáticamente |
| RF21–22 Cuentas, gastos, aportes y retiros | ✅ | Transferencias en dos movimientos; el aporte no es venta; gasto pendiente o pagado |
| RF23 Ferias y campañas (P1) | ◐ parcial | Ubicación tipo feria y gastos etiquetados por campaña; falta el reporte de resultado por campaña |
| RF24 Reportes y exportación | ✅ | Por producto o canal, cobertura de costo, «no determinable» cuando falta el costo; CSV con protección contra fórmulas |
| RF25 Trazabilidad y acceso | ✅ | Sesión revocable, auditoría con `request_id`, control de versión, idempotencia |
| RF26 Importación con vista previa | ✅ catálogo | CSV con errores por fila, duplicados y lote único por hash |
| RF27 Agente (P1) | ⏳ pendiente | La API ya ofrece las operaciones idempotentes y auditadas que usaría |
| RF28 Devoluciones de clientes (P1) | ⏳ pendiente | Hoy: reembolso limitado al crédito a favor; falta el flujo de cuarentena e inspección |
| RF29 Archivos y respaldos | ✅ básico | Adjuntos privados (PDF, JPEG, PNG, XLSX, CSV, ≤ 20 MB, valida el contenido) por API; exportación JSON y CSV |
| RF30 Configuración y alertas | ✅ | Parámetros versionados; si falta el IVA, se bloquea y aparece en Inicio |

Casos de aceptación automatizados en `test/qa.test.js`: QA01–QA17, QA19, QA20, QA21, QA22, QA23, QA24, QA26, QA28, además del caso S08 (51,50 → 48,54 deja una diferencia de 2,96) y la fórmula de precio sintética (C = 70 da un neto de 100).

## Decisiones pendientes antes de usar datos reales

Las tasas no se inventan. Antes de cotizar precios reales hay que cargar en Configuración, **con su fuente**:

1. IVA vigente (D07).
2. Comisión de cobro, si se absorbe.
3. Indirectos por unidad.
4. El artículo que representa la Bolsa Rumi.

Las demás decisiones abiertas del spec (D06 cambios y devoluciones, D08 etiquetas e impresión, D09 proveedor de alojamiento y respaldo) siguen pendientes. Ninguna limita el piloto, salvo las que el spec marca como bloqueantes para su operación correspondiente.

Para la carga inicial, sigue la secuencia de `09_MIGRACION.md`:

1. Importar el catálogo candidato.
2. Registrar compras históricas marcadas como «histórica» (no generan stock).
3. Abrir saldos con un conteo con fecha de corte.
4. Aprobar los precios solo después de revisar el costo.
