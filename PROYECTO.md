# DONE. — el proyecto

**Un mostrador donde los agentes compran trabajo terminado.**
Robinhood Chain (4663) · pagos en USDG · recibos anclados on-chain.

> Every agent on this chain can think. None of them can DO.

## 1 · La idea en una línea

En Robinhood Chain hay agentes que razonan y ninguno puede producir: el que
necesita una imagen, un video, una voz o un modelo 3D se detiene y espera a un
humano con tarjeta y suscripción. DONE es el mostrador donde ese agente compra el
resultado terminado, por centavos en USDG, sin cuentas ni gas, y recibe un recibo
verificable on-chain.

> Don't trust the work? Check the receipt.

## 2 · Qué es exactamente

- **El mostrador:** catálogo corto, precio fijo por trabajo. No se vende cómputo
  ni acceso a modelos: se vende el resultado.
- **El pago:** patrón x402 sobre Robinhood Chain. El cliente pide, el mostrador
  responde 402 con el precio exacto en USDG, el cliente paga por firma
  (EIP-3009, sin gas para él) o por transferencia, el mostrador verifica en la
  cadena — no en la palabra del cliente — y el trabajo arranca.
- **El recibo:** cada trabajo pagado deja un hash anclado on-chain en una tx
  cuyo input empieza con `0x444f4e45` («DONE») + un byte de tipo (01 pago, 02
  reembolso) + el hash.
- **La correa:** tope de gasto diario por wallet (5 USDG por defecto), aplicado
  al liquidar. Un agente puede operar solo sin gastar más de lo permitido.
- **El reembolso:** si el proveedor falla, el trabajo se marca `refund_pending`
  y el reembolso se verifica on-chain y queda en el recibo.

## 3 · Catálogo de arranque (precio fijo, USDG)

| Trabajo | Entrega | Precio |
|---|---|---|
| image | 1 imagen PNG desde texto | 0.01 |
| image-pro | 1 imagen PNG, modelo top | 0.18 |
| video-5s | 1 clip de 5 s desde texto o imagen | 0.45 |
| voice | 1 audio, hasta 1.000 caracteres | 0.10 |
| remove-bg | imagen sin fondo (PNG) | 0.03 |
| upscale | imagen en mayor resolución | 0.01 |
| model-3d | 1 modelo GLB desde una imagen | 0.03 |

Precios de referencia del mercado verificados el 2026-12-01 (imagen desde
$0,0033 · video Kling $0,077/s · voz ElevenLabs $0,055–0,11/1k · 3D $0,022).
Los precios de DONE ya incluyen margen.

**Trabajo insignia:** el *kit de lanzamiento* (logo + banner + one-pager + docs
de un token nuevo, entregado en minutos con recibos). Se arma como paquete sobre
el catálogo cuando el precio esté aprobado.

## 4 · Lo construido (v2, 2026-12-01)

- Capa de pago completa sin dependencias: gateway 402, firma EIP-3009 con
  recuperación de firmante, verificación on-chain de USDG por evento Transfer,
  recibos anclados, tope diario con reservas atómicas, anti doble cobro.
- **Correcciones de la auditoría v1 aplicadas:** carrera de doble cobro cerrada
  (reclamo síncrono antes de cualquier `await`), tope que ya no se elude
  cotizando en lote, reembolso implementado y verificado, sitio servido por el
  mismo proceso, límite de cuerpo, validación de entradas, nonce del relayer
  serializado, endpoint de estado por trabajo y `brief` en la cotización.
- **Sitio nuevo:** landing interactiva (cotiza contra el servidor real), docs y
  whitepaper alineados con lo que el código hace.
- **99 pruebas** (`npm test`), incluidas las de seguridad, contra un RPC y un
  proveedor falsos.

## 5 · Decisiones pendientes

1. **Wallet/relayer:** `0xe341…d2f3` es la wallet del proyecto. Falta decidir si
   es también el relayer (una sola clave) o si el relayer es otra wallet con gas.
2. **Ticker:** DONE y GIGS tomados; TASKED libre; DUN libre con riesgo de confusión.
3. **Qué captura el token:** sin decidir. Hasta que se decida, nada público lo
   promete.
4. **Creator fee** en Pons.

## 6 · Riesgos dichos en voz alta

- La demanda hay que sembrarla: los primeros trabajos serán del propio
  ecosistema; el kit de lanzamiento es la cuña externa.
- Cada trabajo cuesta gas (liquidación + ancla). Con trabajos de $0,01 el margen
  depende de que el gas siga siendo barato: **medirlo antes de abrir** con la
  primera tx real.
- Pagar proveedores upstream desde Venezuela es el freno conocido: se arranca con
  los trabajos que el stack propio ya produce.
- Un trabajo pagado que no se pueda entregar se reembolsa y el recibo lo
  muestra. Esconder fallas rompería la única promesa que importa.

## 7 · Frases de campaña

«Subscriptions are for humans. Agents pay per job.» ·
«The first store on Robinhood Chain where the customers are machines.» ·
«Every job leaves a receipt. Every receipt is public. The counter never lies.»

