'use strict';
/* DONE — catálogo de trabajos. Precio fijo por trabajo, en USDG.
   El cliente compra un RESULTADO, no un modelo: por eso cada entrada se
   nombra por lo que entrega. priceMicro = precio en micro-USDG (6 decimales)
   ya con el margen incluido sobre el coste de referencia del proveedor.

   execute(job) es el ÚNICO punto donde entra el proveedor real:
   - job.item === 'image' y FAL_KEY definida: se entrega de verdad con
     fal.ai (FLUX.1 [schnell]) y se devuelve la URL de la imagen.
   - DONE_PROVIDER_WEBHOOK: se hace POST {job_id, item, prompt} y se espera
     {delivered:true, output}.
   - Sin nada configurado: stub honesto. Devuelve delivered:false y el
     trabajo queda "paid_pending_provider" — nunca se marca entregado sin
     haber entregado.
   Un error HTTP, un timeout o una respuesta inválida cuentan como fallo del
   proveedor y disparan el reembolso. */

const PROVIDER_TIMEOUT_MS = Number(process.env.DONE_PROVIDER_TIMEOUT_MS || 25000);
const MAX_PROMPT = 1000;
const MAX_BRIEF = 4000;

const FAL_KEY = String(process.env.FAL_KEY || '').trim();
const FAL_BASE = String(process.env.FAL_BASE_URL || 'https://fal.run').replace(/\/+$/, '');
const FAL_MODEL = String(process.env.FAL_MODEL || 'fal-ai/flux/schnell');
const FAL_TIMEOUT_MS = Number(process.env.FAL_TIMEOUT_MS || 60000);

/* Proveedor de imagen: 'auto' (fal si hay clave, si no pollinations),
   'fal', 'pollinations' u 'off'. Nunca se marca entregado sin un archivo real. */
const IMAGE_PROVIDER = String(process.env.DONE_IMAGE_PROVIDER || 'auto').toLowerCase();
const POLLI_BASE = String(process.env.POLLINATIONS_BASE || 'https://image.pollinations.ai/prompt').replace(/\/+$/, '');
const IMAGE_TIMEOUT_MS = Number(process.env.DONE_IMAGE_TIMEOUT_MS || FAL_TIMEOUT_MS);
const IMAGE_ITEMS = new Set(['image', 'image-pro']);

/* 3D: TRELLIS en fal.ai (imagen -> GLB). Usa la cola, porque un 3D tarda
   minutos y el endpoint síncrono no es fiable para eso. */
const FAL_MODEL_3D = String(process.env.FAL_MODEL_3D || 'fal-ai/trellis');
const FAL_QUEUE_URL = String(process.env.FAL_QUEUE_URL || 'https://queue.fal.run').replace(/\/+$/, '');
const FAL3D_TIMEOUT_MS = Number(process.env.DONE_3D_TIMEOUT_MS || 240000);
const THREE_D_ITEMS = new Set(['model-3d']);

const JOBS = [
  { id: 'image',      name: 'One image',           delivers: '1 image (PNG), generated from your text',       priceMicro: 10000n,  requiresPrompt: true,  ref: 'FLUX.1 [schnell] $0.0033/MP' },
  { id: 'image-pro',  name: 'One image, pro',      delivers: '1 image (PNG), top quality model',              priceMicro: 180000n, requiresPrompt: true,  ref: 'Nano Banana Pro $0.165/img' },
  { id: 'video-5s',   name: 'One 5s video',        delivers: '1 video clip, 5 seconds, from text or image',   priceMicro: 450000n, requiresPrompt: true,  ref: 'Kling 2.5 Turbo Pro $0.077/s' },
  { id: 'voice',      name: 'One voice-over',      delivers: '1 audio file, up to 1,000 characters of text',  priceMicro: 100000n, requiresPrompt: true,  ref: 'ElevenLabs TTS $0.055–0.11/1k chars' },
  { id: 'remove-bg',  name: 'Background removed',  delivers: 'Your image back with no background (PNG)',      priceMicro: 30000n,  requiresPrompt: false, ref: 'RMBG 2.0 $0.0198/img' },
  { id: 'upscale',    name: 'Image upscaled',      delivers: 'Your image back, higher resolution',            priceMicro: 10000n,  requiresPrompt: false, ref: 'Crisp Upscale $0.0044/img' },
  { id: 'model-3d',   name: 'One 3D model',        delivers: '1 3D model (GLB) from one image',               priceMicro: 30000n,  requiresPrompt: false, ref: 'TRELLIS $0.022/gen' },
];

function get(id) { return JOBS.find((j) => j.id === id) || null; }

function publicCatalog() {
  return JOBS.map((j) => ({
    id: j.id,
    name: j.name,
    delivers: j.delivers,
    price_usdg: Number(j.priceMicro) / 1e6,
    requires_prompt: j.requiresPrompt,
    available: availableFor(j.id),
  }));
}

/* Prompt: obligatorio en image, image-pro, video-5s y voice. Nunca se
   trunca en silencio: o pasa el tope o se rechaza con un error claro. */
function parsePrompt(raw) {
  if (raw === undefined || raw === null) return { text: null, error: null };
  if (typeof raw !== 'string') return { text: null, error: 'bad_prompt' };
  const text = raw.trim();
  if (!text) return { text: null, error: 'empty_prompt' };
  if (text.length > MAX_PROMPT) return { text: null, error: 'prompt_too_long' };
  return { text, error: null };
}

function cleanBrief(brief) {
  if (typeof brief !== 'string') return null;
  const text = brief.trim();
  if (!text) return null;
  return text.slice(0, MAX_BRIEF);
}

/* fal.ai — FLUX.1 [schnell]. Devuelve la URL de la imagen entregada. */
async function falImage(prompt) {
  const res = await fetch(FAL_BASE + '/' + FAL_MODEL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Key ' + FAL_KEY },
    body: JSON.stringify({
      prompt,
      num_images: 1,
      image_size: 'square_hd',
      enable_safety_checker: true,
    }),
    signal: AbortSignal.timeout(FAL_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error('fal_http_' + res.status);

  let data;
  try { data = await res.json(); }
  catch { throw new Error('fal_bad_json'); }

  const first = data && Array.isArray(data.images) ? data.images[0] : null;
  const output = first && (first.url || first.url_path) ? (first.url || first.url_path) : null;
  if (!output) throw new Error('fal_no_image');
  return output;
}

/* pollinations.ai — FLUX sin clave. La URL es el entregable, pero antes se
   comprueba que devuelve una imagen de verdad (si no, falla y hay reembolso). */
function pollinationsUrl(prompt) {
  const u = new URL(POLLI_BASE + '/' + encodeURIComponent(prompt));
  u.searchParams.set('width', '1024');
  u.searchParams.set('height', '1024');
  u.searchParams.set('nologo', 'true');
  u.searchParams.set('model', 'flux');
  return u.toString();
}

async function pollinationsImage(prompt) {
  const url = pollinationsUrl(prompt);
  const res = await fetch(url, {
    headers: { range: 'bytes=0-2047' },
    signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error('pollinations_http_' + res.status);
  const ct = String(res.headers.get('content-type') || '');
  if (!ct.startsWith('image/')) throw new Error('pollinations_not_image');
  try { if (res.body) await res.body.cancel(); } catch { /* noop */ }
  return url;
}

function imageProviderName() {
  if (IMAGE_PROVIDER === 'off') return 'stub';
  if (IMAGE_PROVIDER === 'pollinations') return 'pollinations/flux';
  if (IMAGE_PROVIDER === 'fal') return FAL_KEY ? 'fal.ai/flux-schnell' : 'stub';
  return FAL_KEY ? 'fal.ai/flux-schnell' : 'pollinations/flux';
}

async function falQueue(model, input) {
  const post = await fetch(FAL_QUEUE_URL + '/' + model, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Key ' + FAL_KEY },
    body: JSON.stringify({ input }),
    signal: AbortSignal.timeout(30000),
  });
  if (!post.ok) throw new Error('fal_queue_' + post.status);
  const q = await post.json();
  if (!q.status_url || !q.response_url) throw new Error('fal_queue_shape');
  const start = Date.now();
  for (;;) {
    if (Date.now() - start > FAL3D_TIMEOUT_MS) throw new Error('fal_timeout');
    const s = await fetch(q.status_url, { headers: { authorization: 'Key ' + FAL_KEY }, signal: AbortSignal.timeout(20000) });
    const st = await s.json();
    if (st.status === 'COMPLETED') break;
    if (st.status === 'FAILED' || st.error) throw new Error('fal_failed');
    await new Promise((r) => setTimeout(r, 3000));
  }
  const res = await fetch(q.response_url, { headers: { authorization: 'Key ' + FAL_KEY }, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error('fal_response_' + res.status);
  return res.json();
}

function meshUrlOf(out) {
  return (out && (out.model_mesh && out.model_mesh.url))
    || (out && out.mesh && out.mesh.url)
    || (out && out.glb && out.glb.url)
    || (out && out.output && out.output.url)
    || null;
}

/* Descarga el GLB del proveedor y lo devuelve como bytes. */
async function modelBytes(job) {
  if (!FAL_KEY) throw new Error('fal_not_configured');
  if (!job || !job.image) throw new Error('image_required');
  const out = await falQueue(FAL_MODEL_3D, { image_url: job.image });
  const url = meshUrlOf(out);
  if (!url) throw new Error('fal3d_no_mesh');
  const res = await fetch(url, { signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw new Error('fal3d_download_' + res.status);
  return { bytes: Buffer.from(await res.arrayBuffer()), type: String(res.headers.get('content-type') || 'model/gltf-binary') };
}

/* ¿Hay proveedor real para este item? Sin proveedor no se cobra: el quote
   responde 503 y el catálogo lo marca como no disponible. */
function availableFor(itemId) {
  const webhook = Boolean(process.env.DONE_PROVIDER_WEBHOOK);
  if (itemId === 'image' || itemId === 'image-pro') return imageProviderName() !== 'stub' || webhook;
  if (itemId === 'model-3d') return model3dAvailable() || webhook;
  return webhook;
}

function model3dAvailable() {
  return Boolean(FAL_KEY);
}

async function executeImage(prompt) {
  if (IMAGE_PROVIDER === 'off') return { delivered: false, output: null };
  if (IMAGE_PROVIDER === 'fal' || (IMAGE_PROVIDER === 'auto' && FAL_KEY)) {
    if (!FAL_KEY) return { delivered: false, output: null };
    return { delivered: true, output: await falImage(prompt) };
  }
  if (IMAGE_PROVIDER === 'pollinations' || IMAGE_PROVIDER === 'auto') {
    return { delivered: true, output: await pollinationsImage(prompt) };
  }
  return { delivered: false, output: null };
}

/* Bytes de la imagen: es lo que se guarda y se entrega. La URL del proveedor
   nunca se publica (pollinations lleva el prompt en el path). */
async function imageBytes(prompt) {
  if (IMAGE_PROVIDER === 'fal' || (IMAGE_PROVIDER === 'auto' && FAL_KEY)) {
    if (!FAL_KEY) throw new Error('fal_not_configured');
    const url = await falImage(prompt);
    const res = await fetch(url, { signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS) });
    if (!res.ok) throw new Error('fal_download_' + res.status);
    const type = String(res.headers.get('content-type') || 'image/png');
    if (!type.startsWith('image/')) throw new Error('fal_not_image');
    return { bytes: Buffer.from(await res.arrayBuffer()), type };
  }
  const url = pollinationsUrl(prompt);
  const res = await fetch(url, { signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS) });
  if (!res.ok) throw new Error('pollinations_http_' + res.status);
  const type = String(res.headers.get('content-type') || '');
  if (!type.startsWith('image/')) throw new Error('pollinations_not_image');
  return { bytes: Buffer.from(await res.arrayBuffer()), type };
}

/* Punto de integración del proveedor. Devuelve { delivered, output }.
   Para 'image' solo confirma que hay proveedor: los bytes los guarda el
   servidor, así el recibo apunta a un archivo nuestro y no al upstream. */
async function execute(job) {
  if (!job) return { delivered: false, output: null };

  if (THREE_D_ITEMS.has(job.item)) {
    return { delivered: model3dAvailable(), output: null };
  }
  if (IMAGE_ITEMS.has(job.item) && job.prompt && imageProviderName() !== 'stub') {
    return { delivered: true, output: null };
  }

  const url = process.env.DONE_PROVIDER_WEBHOOK;
  if (!url) return { delivered: false, output: null };

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(process.env.DONE_PROVIDER_TOKEN ? { authorization: 'Bearer ' + process.env.DONE_PROVIDER_TOKEN } : {}),
    },
    body: JSON.stringify({ job_id: job.id, item: job.item, prompt: job.prompt || null, amount_micro: job.amountMicro }),
    signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
  });

  if (!res.ok) throw new Error('provider_http_' + res.status);

  let data;
  try { data = await res.json(); }
  catch { throw new Error('provider_bad_json'); }

  if (data && data.delivered === true) {
    return { delivered: true, output: data.output === undefined ? null : data.output };
  }
  return { delivered: false, output: null };
}

module.exports = {
  JOBS, get, publicCatalog, execute, parsePrompt, cleanBrief, imageBytes, modelBytes, model3dAvailable, availableFor, THREE_D_ITEMS,
  MAX_PROMPT, MAX_BRIEF,
  providers: {
    fal: Boolean(FAL_KEY),
    webhook: Boolean(process.env.DONE_PROVIDER_WEBHOOK),
    image: imageProviderName(),
  },
};


