# LAUNCH — DONE. (runbook)

Wallet del proyecto: **`0xe3414d74274c613c2ef3a6990544590ce9a5d2f3`**
Verificada on-chain el 2026-12-01: EOA nueva, `nonce 0`, `0 ETH`, `0 USDG`.
Es la wallet pública que aparece en la landing y la que recibe los pagos
(`DONE_TREASURY`). Nada se firma desde acá por chat: la clave vive solo en el
entorno del servidor o en la wallet del dueño.

---

## Fase 0 · Decisiones (solo el dueño)

- [x] **Wallet del proyecto:** `0xe341…d2f3` (arriba).
- [ ] **¿La misma wallet es el relayer?** Si sí, una sola clave y una sola
      wallet con gas. Si no, el relayer necesita **gas** y la treasury recibe
      los USDG.
- [ ] **Ticker:** DONE y GIGS están tomados en Pons; TASKED está libre; DUN está
      libre con riesgo de confusión con DUNE. (La marca «DONE.» no imprime
      ticker en ningún lado hasta decidirlo.)
- [ ] **Qué captura el token:** acceso/prioridad, o acceso + parte del margen
      con contrato de distribución. **Hasta que se decida, ni el sitio ni el
      whitepaper prometen utilidad** — el whitepaper lo dice así, en voz alta.
- [ ] **Creator fee** (el patrón reciente es 3%; el formulario de Pons parte en 0%).

## Fase 1 · Producción del mostrador

- [ ] Fondear la wallet con gas si va a ser relayer (0.01 ETH alcanza para
      cientos de trabajos a los fees actuales; medilo con `eth_gasPrice`).
- [ ] Servidor (VPS o la máquina del dueño) con `Node 20.6+`.
- [ ] `.env` a partir de `.env.example`, con `DONE_TREASURY` ya puesto.
- [ ] `npm test` → 99/99.
- [ ] `npm start` y verificar `GET /api/health` (`mode: verify-only`).
- [ ] Si hay relayer: `RELAYER_PRIVATE_KEY` en el entorno, reiniciar y confirmar
      `mode: settle`.
- [ ] Prueba real de punta a punta con **0.01 USDG**:
      quote → firma → recibo con `anchor_tx` visible en el explorador
      (`robinhoodchain.blockscout.com`, input `0x444f4e45 01 …`).
- [ ] Conectar el proveedor: `DONE_PROVIDER_WEBHOOK` (o dejar el stub y
      entregar a mano con `/api/admin/deliver` las primeras semanas).
- [ ] `DONE_ADMIN_TOKEN` fuerte y guardado fuera del repo.
- [ ] Backup diario de `DONE_DATA_DIR` (sobre todo `used.json`).

## Fase 2 · El mostrador abre (sin token)

- [ ] Dominio + TLS (Caddy o nginx apuntando a `:8790`).
- [ ] Publicar el sitio (lo sirve el mismo proceso: `/`, `/docs.html`,
      `/whitepaper.html`).
- [ ] Probar en móvil y escritorio.
- [ ] Sembrar trabajos reales: proyectos propios + DevsOnly. Sin enlazar
      Telegram en ningún material público.
- [ ] Kit de lanzamiento como paquete con precio (logo + banner + one-pager +
      docs) cuando el precio esté aprobado.
- [ ] Mínimo de días de historial visible en `/api/jobs` y recibos antes de
      hablar del token.

## Fase 3 · Token (solo con Fase 0 completa)

- [ ] Si la decisión fue «parte del margen»: contrato de distribución
      construido, probado y su dirección publicada **antes** de lanzar.
- [ ] Whitepaper v2 con cifras finales: supply, reparto, unlock con fecha, fee,
      contrato. Nada se promete en v1 que no esté en v2.
- [ ] Formulario de Pons (nombre DONE., ticker, logo, descripción).
- [ ] El mismo día: dirección del token enlazada en la landing y en el
      whitepaper; primer post desde la cuenta del proyecto.

## Reglas que no se rompen

- Sin seed ni claves por chat, jamás. Se prepara; el dueño firma.
- Ninguna cifra pública sin verificar.
- Nada de prometer tokenomics antes de la decisión de la Fase 0.
- Telegram no se enlaza en ningún material público.
- Un trabajo pagado que no se puede entregar se reembolsa y el recibo lo
  muestra. Esconder fallas rompe la única promesa que importa.

