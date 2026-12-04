'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const PYTHON = process.env.DONE_PYTHON || 'python3';
/* DONE — catálogo de trabajos. Precio fijo por trabajo, en USDG.
   El cliente compra un RESULTADO, no un modelo: por eso cada entrada se
   nombra por lo que entrega. priceMicro = precio en micro-USDG (6 decimales)
   ya con el margen incluido sobre el coste de referencia del proveedor.

   execute(job) es el ÚNICO punto donde entra el proveedor real:
   - image / image-pro: con FAL_KEY se entregan con fal.ai; sin ella,
     pollinations (FLUX) — en ambos casos el servidor guarda los bytes y el
     recibo apunta a un archivo nuestro.
   - model-3d: TRELLIS en fal.ai (cola, imagen -> GLB).
   - video-5s / voice / remove-bg / upscale: fal.ai por la cola (kling,
     elevenlabs, birefnet, clarity-upscaler). Sin FAL_KEY quedan stub.
   - DONE_PROVIDER_WEBHOOK: POST {job_id, item, prompt, image} y se espera
     {delivered:true, output}. Es el fallback genérico.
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

/* Modelos por trabajo (configurables: si una id cambia en fal, se ajusta por
   env sin redeploy). */
const FAL_MODEL_PRO = String(process.env.FAL_MODEL_PRO || 'fal-ai/flux-pro/v1.1');
const FAL_MODEL_3D = String(process.env.FAL_MODEL_3D || 'fal-ai/trellis');
const FAL_MODEL_VIDEO = String(process.env.FAL_MODEL_VIDEO || 'fal-ai/kling-video/v2.5/turbo/pro');
const FAL_MODEL_VOICE = String(process.env.FAL_MODEL_VOICE || 'fal-ai/elevenlabs/multilingual-v2');
const FAL_MODEL_REMBG = String(process.env.FAL_MODEL_REMBG || 'fal-ai/birefnet/v2');
const FAL_MODEL_UPSCALE = String(process.env.FAL_MODEL_UPSCALE || 'fal-ai/clarity-upscaler');

const FAL_QUEUE_URL = String(process.env.FAL_QUEUE_URL || 'https://queue.fal.run').replace(/\/+$/, '');
const FAL3D_TIMEOUT_MS = Number(process.env.DONE_3D_TIMEOUT_MS || 240000);

/* Meshy — 3D (imagen -> GLB) por REST v2. Modelo rápido y económico:
   meshy-t2.5 (Smart Topology, malla limpia lista para juegos). */
const MESHY_KEY = String(process.env.DONE_MESHY_KEY || '').trim();
const MESHY_BASE = String(process.env.DONE_MESHY_BASE || 'https://api.meshy.ai').replace(/\/+$/, '');
const MESHY_MODEL = String(process.env.DONE_MESHY_MODEL || 'meshy-t2.5');
const MESHY_POLYCOUNT = Number(process.env.DONE_MESHY_POLYCOUNT || 15000);
const MESHY_TEXTURE_MODEL = String(process.env.DONE_MESHY_TEXTURE_MODEL || 'meshy-n1');
const MESHY_TIMEOUT_MS = Number(process.env.DONE_MESHY_TIMEOUT_MS || 240000);

/* OpenRouter — imagen pro y voz (pago con cripto). */
const OR_KEY = String(process.env.OPENROUTER_API_KEY || '').trim();
const OR_BASE = String(process.env.OPENROUTER_BASE || 'https://openrouter.ai/api/v1').replace(/\/+$/, '');
const OR_MODEL_IMAGE = String(process.env.OPENROUTER_MODEL_IMAGE || 'google/gemini-nano-banana-2.1');

/* Darkwoods — video (Kling/Seedance) pagado en USDG. Flujo: quote → generate → poll. */
const DW_KEY = String(process.env.DONE_DARKWOODS_KEY || '').trim();
const DW_BASE = String(process.env.DONE_DARKWOODS_BASE || 'https://api.darkwoods.ai/v1').replace(/\/+$/, '');
const DW_VIDEO_MODEL = String(process.env.DONE_DARKWOODS_VIDEO_MODEL || 'seedance-2.0');
const DW_VIDEO_RESOLUTION = String(process.env.DONE_DARKWOODS_VIDEO_RESOLUTION || '480p');
const DW_VIDEO_ASPECT = String(process.env.DONE_DARKWOODS_VIDEO_ASPECT || '16:9');
const DW_VIDEO_DURATION = Number(process.env.DONE_DARKWOODS_VIDEO_DURATION || 5);
const DW_TIMEOUT_MS = Number(process.env.DONE_DARKWOODS_TIMEOUT_MS || 300000);

const THREE_D_ITEMS = new Set(['model-3d']);
/* Trabajos de medio (video, voz, quitar fondo, escalar) entregados por fal. */
const MEDIA_ITEMS = new Set(['video-5s', 'voice', 'remove-bg', 'upscale']);

const JOBS = [
  { id: 'image',      name: 'One image',           delivers: '1 image (PNG), generated from your text',       priceMicro: 10000n,  costMicro: 0n,      requiresPrompt: true,  ref: 'FLUX.1 [schnell] $0.0033/MP' },
  { id: 'image-pro',  name: 'One image, pro',      delivers: '1 image (PNG), top quality model',              priceMicro: 180000n, costMicro: 40000n,  requiresPrompt: true,  ref: 'Nano Banana Pro $0.165/img' },
  { id: 'video-5s',   name: 'One 5s video',        delivers: '1 video clip, 5 seconds, from text or image',   priceMicro: 750000n, costMicro: 450000n, requiresPrompt: true,  ref: 'Seedance 2.0 $0.508/clip (480p)' },
  { id: 'voice',      name: 'One voice-over',      delivers: '1 audio file, up to 1,000 characters of text',  priceMicro: 100000n, costMicro: 0n,      requiresPrompt: true,  ref: 'ElevenLabs TTS $0.055–0.11/1k chars' },
  { id: 'remove-bg',  name: 'Background removed',  delivers: 'Your image back with no background (PNG)',      priceMicro: 30000n,  costMicro: 0n,      requiresPrompt: false, ref: 'RMBG 2.0 $0.0198/img' },
  { id: 'upscale',    name: 'Image upscaled',      delivers: 'Your image back, higher resolution',            priceMicro: 10000n,  costMicro: 0n,      requiresPrompt: false, ref: 'Crisp Upscale $0.0044/img' },
  { id: 'model-3d',   name: 'One 3D model',        delivers: '1 3D model (GLB) from your text',                priceMicro: 750000n, costMicro: 150000n, requiresPrompt: true,  ref: 'Meshy Smart Topology (t2.5)' },
];

/* Costo estimado del proveedor por trabajo (micro-USDG). La ganancia neta =
   precio − costo; el 75% va a stakers y el 25% a buyback-and-burn. */
function costOf(id) {
  const j = get(id);
  return j ? j.costMicro : 0n;
}

function get(id) { return JOBS.find((j) => j.id === id) || null; }

function publicCatalog() {
  return JOBS.map((j) => ({
    id: j.id,
    name: j.name,
    delivers: j.delivers,
    price_usdg: Number(j.priceMicro) / 1e6,
    requires_prompt: j.requiresPrompt,
    needs_image: j.id === 'remove-bg' || j.id === 'upscale',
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

/* ---------------- fal.ai ---------------- */

/* Síncrono (fal.run): para imágenes, que tardan segundos. */
async function falRunSync(model, input) {
  const res = await fetch(FAL_BASE + '/' + model, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Key ' + FAL_KEY },
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(FAL_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error('fal_http_' + res.status);
  try { return await res.json(); } catch { throw new Error('fal_bad_json'); }
}

/* Cola (queue.fal.run): para 3D, video y cualquier trabajo de minutos. */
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

/* Extrae una URL de las formas que fal suele devolver. */
function firstImageUrl(out) {
  return (out && Array.isArray(out.images) && out.images[0] && (out.images[0].url || out.images[0].url_path))
    || (out && out.image && out.image.url)
    || (out && out.output && out.output.url)
    || (out && typeof out.output === 'string' ? out.output : null)
    || null;
}
function videoUrlOf(out) {
  return (out && out.video && out.video.url)
    || (out && typeof out.video === 'string' ? out.video : null)
    || (out && out.output && out.output.url)
    || (out && typeof out.output === 'string' ? out.output : null)
    || null;
}
function audioUrlOf(out) {
  return (out && out.audio && out.audio.url)
    || (out && typeof out.audio === 'string' ? out.audio : null)
    || (out && out.output && out.output.url)
    || (out && typeof out.output === 'string' ? out.output : null)
    || null;
}
function meshUrlOf(out) {
  return (out && (out.model_mesh && out.model_mesh.url))
    || (out && out.mesh && out.mesh.url)
    || (out && out.glb && out.glb.url)
    || (out && out.output && out.output.url)
    || null;
}

/* imagen estándar (schnell) por fal. Devuelve la URL entregada. */
async function falImage(prompt) {
  const out = await falRunSync(FAL_MODEL, {
    prompt,
    num_images: 1,
    image_size: 'square_hd',
    enable_safety_checker: true,
  });
  const url = firstImageUrl(out);
  if (!url) throw new Error('fal_no_image');
  return url;
}

/* imagen pro por fal. */
async function falImagePro(prompt) {
  const out = await falRunSync(FAL_MODEL_PRO, { prompt, num_images: 1 });
  const url = firstImageUrl(out);
  if (!url) throw new Error('fal_no_image');
  return url;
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

/* ---------------- bytes entregables ---------------- */

async function downloadBytes(url, timeoutMs) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error('download_' + res.status);
  return { bytes: Buffer.from(await res.arrayBuffer()), type: String(res.headers.get('content-type') || '') };
}

/* Bytes de la imagen: es lo que se guarda y se entrega. La URL del proveedor
   nunca se publica (pollinations lleva el prompt en el path). */
async function imageBytes(prompt, pro) {
  if (pro && OR_KEY) return orImageBytes(prompt);
  if (pro && FAL_KEY) {
    const url = await falImagePro(prompt);
    const got = await downloadBytes(url, IMAGE_TIMEOUT_MS);
    if (!String(got.type).startsWith('image/')) throw new Error('fal_not_image');
    return got;
  }
  if (IMAGE_PROVIDER === 'fal' || (IMAGE_PROVIDER === 'auto' && FAL_KEY)) {
    if (!FAL_KEY) throw new Error('fal_not_configured');
    const url = await falImage(prompt);
    const got = await downloadBytes(url, IMAGE_TIMEOUT_MS);
    if (!String(got.type).startsWith('image/')) throw new Error('fal_not_image');
    return got;
  }
  const url = pollinationsUrl(prompt);
  const got = await downloadBytes(url, IMAGE_TIMEOUT_MS);
  if (!String(got.type).startsWith('image/')) throw new Error('pollinations_not_image');
  return got;
}

/* 3D por Meshy (imagen -> GLB, REST v2). Rápido y económico. */
async function meshyModelBytes(job) {
  const useText = Boolean(job && job.prompt) && !(job && job.image);
  if (!useText && !(job && job.image)) throw new Error('prompt_or_image_required');
  const body = {
    ai_model: MESHY_MODEL,
    target_polycount: MESHY_POLYCOUNT,
    texture_model: MESHY_TEXTURE_MODEL,
    should_texture: true,
    target_formats: ['glb'],
  };
  if (useText) body.prompt = job.prompt; else body.image_url = job.image;
  const submit = await fetch(MESHY_BASE + (useText ? '/openapi/v2/text-to-3d' : '/openapi/v2/image-to-3d'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + MESHY_KEY },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  if (!submit.ok) throw new Error('meshy_http_' + submit.status);
  const sub = await submit.json();
  const taskId = sub && sub.id;
  if (!taskId) throw new Error('meshy_no_task');
  const start = Date.now();
  let st = sub;
  for (;;) {
    if (st && st.status === 'SUCCEEDED') break;
    if (st && (st.status === 'FAILED' || st.status === 'CANCELED')) throw new Error('meshy_failed');
    if (Date.now() - start > MESHY_TIMEOUT_MS) throw new Error('meshy_timeout');
    await new Promise((r) => setTimeout(r, 4000));
    const s = await fetch(MESHY_BASE + '/openapi/v2/tasks/' + taskId, { headers: { authorization: 'Bearer ' + MESHY_KEY }, signal: AbortSignal.timeout(20000) });
    st = await s.json();
  }
  const glb = st && st.output && st.output.model_urls && st.output.model_urls.glb;
  if (!glb) throw new Error('meshy_no_glb');
  return downloadBytes(glb, 120000);
}

/* imagen pro por OpenRouter. Devuelve bytes. */
async function orImageBytes(prompt) {
  const res = await fetch(OR_BASE + '/images/generations', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + OR_KEY },
    body: JSON.stringify({ model: OR_MODEL_IMAGE, prompt, n: 1, size: '1024x1024' }),
    signal: AbortSignal.timeout(90000),
  });
  if (!res.ok) throw new Error('or_http_' + res.status);
  const data = await res.json();
  const first = data && data.data && data.data[0];
  if (first && first.url) return downloadBytes(first.url, IMAGE_TIMEOUT_MS);
  if (first && first.b64_json) return { bytes: Buffer.from(first.b64_json, 'base64'), type: 'image/png' };
  throw new Error('or_no_image');
}

/* Proveedores self-hosted (gratis, sin clave) vía Python. */
const _pyCache = {};
function pyModuleReady(mod) {
  if (_pyCache[mod]) return true;
  try {
    execFileSync(PYTHON, ['-c', 'import ' + mod], { stdio: 'ignore', timeout: 20000 });
    _pyCache[mod] = true;
    return true;
  }
  catch { return false; }
}
function edgeTtsReady() {
  if (process.env.DONE_VOICE_PROVIDER === 'off') return false;
  return pyModuleReady('edge_tts');
}
function rembgReady() {
  if (process.env.DONE_REMBG_PROVIDER === 'off') return false;
  return pyModuleReady('rembg');
}
function upscaleReady() {
  if (process.env.DONE_UPSCALE_PROVIDER === 'off') return false;
  return pyModuleReady('PIL');
}
/* ¿Hay proveedor (fal o self-hosted) para este item de medio? */
function mediaReadyFor(item) {
  if (item === 'voice') return Boolean(FAL_KEY) || edgeTtsReady();
  if (item === 'remove-bg') return Boolean(FAL_KEY) || rembgReady();
  if (item === 'upscale') return Boolean(FAL_KEY) || upscaleReady();
  if (item === 'video-5s') return videoReady();
  return Boolean(FAL_KEY);
}

/* Darkwoods video: quote → generate (async) → poll → download. */
function videoReady() {
  return Boolean(FAL_KEY) || Boolean(DW_KEY);
}

async function darkwoodsVideoBytes(job) {
  if (!job || !job.prompt) throw new Error('prompt_required');
  const genBody = {
    model: DW_VIDEO_MODEL,
    prompt: job.prompt,
    duration: DW_VIDEO_DURATION,
    resolution: DW_VIDEO_RESOLUTION,
    aspect_ratio: DW_VIDEO_ASPECT,
  };
  const hdr = { 'content-type': 'application/json', authorization: 'Bearer ' + DW_KEY };
  const q = await fetch(DW_BASE + '/media/quotes', { method: 'POST', headers: hdr, body: JSON.stringify(genBody), signal: AbortSignal.timeout(30000) });
  if (!q.ok) throw new Error('dw_quote_http_' + q.status);
  const qj = await q.json();
  const quoteId = qj && qj.id;
  if (!quoteId) throw new Error('dw_no_quote');
  const g = await fetch(DW_BASE + '/videos/generations', { method: 'POST', headers: { ...hdr, prefer: 'respond-async' }, body: JSON.stringify({ ...genBody, quote_id: quoteId }), signal: AbortSignal.timeout(30000) });
  if (!g.ok) throw new Error('dw_gen_http_' + g.status);
  const gj = await g.json();
  const jobId = gj && gj.id;
  if (!jobId) throw new Error('dw_no_job');
  const start = Date.now();
  let st = gj;
  for (;;) {
    if (st && st.status === 'completed') break;
    if (st && (st.status === 'failed' || st.status === 'canceled' || st.status === 'cancelled')) throw new Error('dw_failed');
    if (Date.now() - start > DW_TIMEOUT_MS) throw new Error('dw_timeout');
    await new Promise((r) => setTimeout(r, 5000));
    const s = await fetch(DW_BASE + '/generations/' + jobId, { headers: { authorization: 'Bearer ' + DW_KEY }, signal: AbortSignal.timeout(20000) });
    st = await s.json();
  }
  const content = await fetch(DW_BASE + '/generations/' + jobId + '/content', { headers: { authorization: 'Bearer ' + DW_KEY }, signal: AbortSignal.timeout(120000) });
  if (!content.ok) throw new Error('dw_content_http_' + content.status);
  const bytes = Buffer.from(await content.arrayBuffer());
  if (!bytes.length) throw new Error('dw_empty');
  return { bytes, type: 'video/mp4' };
}

async function edgeTtsBytes(prompt) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'done-tts-'));
  const out = path.join(dir, 'voice.mp3');
  execFileSync(PYTHON, [path.join(__dirname, 'providers', 'tts.py'), prompt, out], { stdio: 'ignore', timeout: 30000, maxBuffer: 1024 * 1024 });
  const bytes = fs.readFileSync(out);
  if (!bytes.length) throw new Error('edge_tts_empty');
  return { bytes, type: 'audio/mpeg' };
}

async function rembgBytes(imageUrl) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'done-rembg-'));
  const inp = path.join(dir, 'in.png');
  const out = path.join(dir, 'out.png');
  const res = await fetch(imageUrl, { signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error('rembg_download_' + res.status);
  fs.writeFileSync(inp, Buffer.from(await res.arrayBuffer()));
  execFileSync(PYTHON, [path.join(__dirname, 'providers', 'rembg.py'), inp, out], { stdio: 'ignore', timeout: 90000, maxBuffer: 1024 * 1024 });
  const bytes = fs.readFileSync(out);
  if (!bytes.length) throw new Error('rembg_empty');
  return { bytes, type: 'image/png' };
}

async function upscaleBytes(imageUrl) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'done-upscale-'));
  const inp = path.join(dir, 'in.png');
  const out = path.join(dir, 'out.png');
  const res = await fetch(imageUrl, { signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error('upscale_download_' + res.status);
  fs.writeFileSync(inp, Buffer.from(await res.arrayBuffer()));
  execFileSync(PYTHON, [path.join(__dirname, 'providers', 'upscale.py'), inp, out], { stdio: 'ignore', timeout: 60000, maxBuffer: 1024 * 1024 });
  const bytes = fs.readFileSync(out);
  if (!bytes.length) throw new Error('upscale_empty');
  return { bytes, type: 'image/png' };
}

/* Descarga el GLB del proveedor y lo devuelve como bytes. Meshy primero. */
async function modelBytes(job) {
  if (MESHY_KEY) return meshyModelBytes(job);
  throw new Error('no_3d_provider');
}

/* video / voz / quitar fondo / escalar por la cola de fal. */
async function falMediaOutput(item, job) {
  let model, input, pick;
  if (item === 'video-5s') {
    model = FAL_MODEL_VIDEO;
    input = job.image ? { prompt: job.prompt, image_url: job.image } : { prompt: job.prompt };
    pick = videoUrlOf;
  } else if (item === 'voice') {
    model = FAL_MODEL_VOICE;
    input = { text: job.prompt };
    pick = audioUrlOf;
  } else if (item === 'remove-bg') {
    model = FAL_MODEL_REMBG;
    input = { image_url: job.image };
    pick = firstImageUrl;
  } else if (item === 'upscale') {
    model = FAL_MODEL_UPSCALE;
    input = { image_url: job.image };
    pick = firstImageUrl;
  } else {
    throw new Error('unknown_media_item');
  }
  const out = await falQueue(model, input);
  const url = pick(out);
  if (!url) throw new Error('fal_' + item.replace(/-/g, '') + '_no_output');
  return url;
}

async function mediaBytes(item, job) {
  if (item === 'voice') {
    if (FAL_KEY) { const url = await falMediaOutput('voice', job); return downloadBytes(url, 120000); }
    if (edgeTtsReady()) return edgeTtsBytes(job.prompt);
    throw new Error('no_voice_provider');
  }
  if (item === 'remove-bg') {
    if (FAL_KEY) { const url = await falMediaOutput('remove-bg', job); return downloadBytes(url, 120000); }
    if (rembgReady()) return rembgBytes(job.image);
    throw new Error('no_rembg_provider');
  }
  if (item === 'upscale') {
    if (FAL_KEY) { const url = await falMediaOutput('upscale', job); return downloadBytes(url, 120000); }
    if (upscaleReady()) return upscaleBytes(job.image);
    throw new Error('no_upscale_provider');
  }
  if (item === 'video-5s') {
    if (FAL_KEY) { const url = await falMediaOutput('video-5s', job); return downloadBytes(url, 120000); }
    if (DW_KEY) return darkwoodsVideoBytes(job);
    throw new Error('no_video_provider');
  }
  throw new Error('unknown_media_item');
}

/* ---------------- disponibilidad ---------------- */

/* ¿Hay proveedor real para este item? Sin proveedor no se cobra: el quote
   responde 503 y el catálogo lo marca como no disponible. */
function availableFor(itemId) {
  const webhook = Boolean(process.env.DONE_PROVIDER_WEBHOOK);
  const fal = Boolean(FAL_KEY);
  const or = Boolean(OR_KEY);
  if (itemId === 'image') return imageProviderName() !== 'stub' || webhook;
  /* image-pro exige un modelo pro: fal, OpenRouter o un webhook. Sin eso no
     se cobra (nada de vender la imagen estándar a precio pro). */
  if (itemId === 'image-pro') return fal || or || webhook;
  if (itemId === 'model-3d') return model3dAvailable() || webhook;
  if (MEDIA_ITEMS.has(itemId)) return mediaReadyFor(itemId) || webhook;
  return webhook;
}

function model3dAvailable() {
  return Boolean(MESHY_KEY);
}

/* ---------------- integración ---------------- */

/* Punto de integración del proveedor. Devuelve { delivered, output }.
   Para image/image-pro/3d/media solo confirma que hay proveedor: los bytes
   los guarda el servidor, así el recibo apunta a un archivo nuestro. */
async function execute(job) {
  if (!job) return { delivered: false, output: null };

  if (THREE_D_ITEMS.has(job.item)) {
    return { delivered: model3dAvailable(), output: null };
  }
  if (job.item === 'image' && job.prompt && imageProviderName() !== 'stub') {
    return { delivered: true, output: null };
  }
  if (job.item === 'image-pro' && job.prompt && (FAL_KEY || OR_KEY)) {
    return { delivered: true, output: null };
  }
  if (MEDIA_ITEMS.has(job.item) && mediaReadyFor(job.item)) {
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
    body: JSON.stringify({ job_id: job.id, item: job.item, prompt: job.prompt || null, image: job.image || null, amount_micro: job.amountMicro }),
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
  JOBS, get, costOf, publicCatalog, execute, parsePrompt, cleanBrief, imageBytes, modelBytes, mediaBytes, model3dAvailable, availableFor, mediaReadyFor,
  THREE_D_ITEMS, MEDIA_ITEMS,
  MAX_PROMPT, MAX_BRIEF,
  providers: {
    get fal() { return Boolean(FAL_KEY); },
    get openrouter() { return Boolean(OR_KEY); },
    get webhook() { return Boolean(process.env.DONE_PROVIDER_WEBHOOK); },
    get image() { return imageProviderName(); },
    get video() { return FAL_KEY ? FAL_MODEL_VIDEO : (DW_KEY ? 'darkwoods/' + DW_VIDEO_MODEL : null); },
    get voice() { return FAL_KEY ? FAL_MODEL_VOICE : (edgeTtsReady() ? 'edge-tts' : null); },
    get remove_bg() { return FAL_KEY ? FAL_MODEL_REMBG : (rembgReady() ? 'rembg' : null); },
    get upscale() { return FAL_KEY ? FAL_MODEL_UPSCALE : (upscaleReady() ? 'lanczos-2x' : null); },
    get model3d() { return MESHY_KEY ? 'meshy/' + MESHY_MODEL : null; },
  },
};
