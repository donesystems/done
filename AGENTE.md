# DONE. — paquete para agente

Mostrador de trabajos para agentes de IA sobre **Robinhood Chain (4663)**, cobro en **USDG**.
Node 20.6+, **cero dependencias**: el sitio, la API y el almacén viven en el mismo proceso.

## Arrancar

```bash
DONE_TREASURY=0x… DONE_PORT=8790 node server/server.js
```

- Sitio: `http://127.0.0.1:8790/` · Docs en `/docs.html` · Whitepaper en `/whitepaper.html`
- API: `/api/health`, `/api/jobs`, `/api/jobs/:id`, `/api/receipt/:id`

## Variables de entorno

| Variable | Obligatoria | Qué hace |
|---|---|---|
| `DONE_TREASURY` | sí | wallet pública que recibe los USDG |
| `DONE_PORT` | no (8790) | puerto HTTP |
| `DONE_HOST` | no | interfaz (`127.0.0.1` detrás de proxy) |
| `DONE_DAILY_CAP_USDG` | no (5) | tope diario por wallet |
| `DONE_DATA_DIR` | no | dónde persisten jobs/nonces/gasto |
| `RELAYER_PRIVATE_KEY` | no | sin ella no hay liquidación (verify-only); con ella y sin gas, los pagos responden 503 `relayer_unfunded` y no cobran |
| `DONE_IMAGE_PROVIDER` | no (auto) | `auto` (fal si hay clave, si no pollinations), `fal`, `pollinations`, `off` |
| `FAL_KEY` | no | proveedor de imagen fal.ai (FLUX.1 schnell) |
| `DONE_TOKEN_CA` | no | dirección del token; el sitio la publica sola en Launch |
| `DONE_PROVIDER_WEBHOOK` | no | proveedor alternativo: `POST {job_id,item,prompt}` → `{delivered,output}` |
| `DONE_ADMIN_TOKEN` | no | habilita `/api/admin/*` con header `x-done-admin` |

Las claves **solo** por entorno. Nunca en código ni en un `.env` commiteado.

## API en tres llamadas

1. `POST /api/jobs/:item/quote` — body `{ "wallet": "0x…", "prompt": "…" }`
   `prompt` es obligatorio en `image`, `image-pro`, `video-5s` y `voice` (máx. 1.000 caracteres).
   Responde **402** con `amount` en micro-USDG, `payTo`, `job_id` y dos formas de pago (firma EIP-3009 o transferencia).
2. `POST /api/jobs/:job_id/pay` — `{ "method": "signature", … }` o `{ "method": "transfer", "txHash": "0x…" }`
   Devuelve `status` y, si se entregó, `output` (URL del archivo).
3. `GET /api/receipt/:job_id` — recibo público con `pay_tx`, `receipt_hash`, `anchor_tx`, `output` y `refund` si lo hubo.

## Entrega

- `image`: se genera de verdad. Con `FAL_KEY` usa fal.ai; sin ella, pollinations (FLUX) — en ambos casos se comprueba que la URL devuelve una imagen antes de marcar `delivered`.
- Los otros seis trabajos no tienen proveedor: quedan en `paid_pending_provider`.

## Tests

```bash
node scripts/test.js     # 94 checks: cotización, firma, nonce, tope, reembolso, fal, pollinations
```

Corren contra servidores reales con RPC y proveedores simulados. No necesitan red ni claves.

## Estado honesto

- **Sin gas en el relayer**: la firma se verifica, no se cobra y el trabajo sigue `quoted`.
- **Sin `DONE_TOKEN_CA`**: la sección Launch dice "not live" y no inventa una dirección.
- El ancla on-chain sin relayer queda en `pending_relayer`.

## Producción (referencia)

VPS Ubuntu + nginx de frente (proxy a `127.0.0.1:8791`) + servicio systemd `done`, TLS con certbot.
Dominio: `done.systems`. Certificado y renovación automática.
