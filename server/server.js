'use strict';
/* DONE · el mostrador — capa de pago por trabajo para agentes.
   Flujo: quote → HTTP 402 con requisitos de pago → el cliente paga en USDG
   (firma EIP-3009 sin gas, o transferencia) → el relayer liquida → recibo
   anclado on-chain → el trabajo corre y se entrega.

   Sin dependencias (Node 20+ / Bun, http nativo). La clave del relayer y la
   treasury viven SOLO en env. Sin RELAYER_PRIVATE_KEY el servicio corre en
   modo "verifica y no liquida": la vía transferencia funciona completa y las
   firmas quedan verificadas a la espera de un operador.

   Invariantes que este archivo debe sostener:
   1. Un pago paga UN trabajo: nonce y tx se reclaman de forma síncrona ANTES
      de cualquier await (ver store.js).
   2. El tope diario se evalúa al liquidar, no solo al cotizar, y es atómico.
   3. Un trabajo pagado que no se puede entregar queda visible como
      refund_pending/refunded; nunca se marca entregado sin entrega.
   4. El recibo anclado prueba el PAGO; el estado de entrega vive en
      /api/receipt y /api/jobs/:id. */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const chain = require('./chain');
const store = require('./store');
const catalog = require('./catalog');
const credits = require('./credits');
const staking = require('./staking');
const { recoverFromDigest, signTx1559, addressFromPrivate, keccak256 } = require('./crypto');

const VERSION = '2.0.0';
const PORT = intEnv(process.env.DONE_PORT || process.env.PORT, 8790);
const HOST = process.env.DONE_HOST || '0.0.0.0';
const TREASURY = String(process.env.DONE_TREASURY || '').trim().toLowerCase();
const RELAYER_KEY = String(process.env.RELAYER_PRIVATE_KEY || '').trim();
const TOKEN_CA = (() => {
  const v = String(process.env.DONE_TOKEN_CA || '').trim().toLowerCase();
  return /^0x[0-9a-f]{40}$/.test(v) ? v : null;
})();
const ADMIN_TOKEN = String(process.env.DONE_ADMIN_TOKEN || '').trim();
const CREDITS_ENABLED = process.env.DONE_CREDITS_ENABLED === '1';
const CORS_ORIGIN = String(process.env.DONE_CORS_ORIGIN || '').trim();
const PROVIDER = Boolean(process.env.DONE_PROVIDER_WEBHOOK);
const QUOTE_TTL_S = intEnv(process.env.DONE_QUOTE_TTL, 600);
const MAX_BODY = intEnv(process.env.DONE_MAX_BODY, 32768);
const SITE_DIR = path.join(__dirname, '..', 'site');
const ANCHOR_PREFIX = '0x444f4e45'; // "DONE" en ASCII
const ANCHOR_KIND = { pay: '01', refund: '02' };

function intEnv(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/* Tope diario: DONE_DAILY_CAP_MICRO (entero) o DONE_DAILY_CAP_USDG (decimal). */
const CAP_MICRO = (() => {
  if (process.env.DONE_DAILY_CAP_MICRO) return BigInt(process.env.DONE_DAILY_CAP_MICRO);
  if (process.env.DONE_DAILY_CAP_USDG) return BigInt(Math.round(Number(process.env.DONE_DAILY_CAP_USDG) * 1e6));
  return 5000000n; // 5 USDG
})();

let RELAYER = null;
if (RELAYER_KEY) {
  try { RELAYER = addressFromPrivate(RELAYER_KEY).toLowerCase(); }
  catch (e) {
    console.error('RELAYER_PRIVATE_KEY inválida: ' + e.message);
    process.exit(1);
  }
}
if (!TREASURY && process.env.NODE_ENV === 'production') {
  console.error('DONE_TREASURY es obligatorio en producción.');
  process.exit(1);
}

const isAddr = (a) => typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a);
const isHex32 = (h) => typeof h === 'string' && /^0x[0-9a-fA-F]{64}$/.test(h);
const nowS = () => Math.floor(Date.now() / 1000);
const usdg = (micro) => Number(micro) / 1e6;
function uint(value) {
  try { const b = BigInt(value); return b >= 0n ? b : null; }
  catch { return null; }
}
function log(event, data) {
  console.log(JSON.stringify({ t: new Date().toISOString(), event, ...data }));
}

/* ---------------- HTTP helpers ---------------- */
function baseHeaders(extra = {}) {
  const h = {
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'strict-origin-when-cross-origin',
    ...extra,
  };
  if (CORS_ORIGIN) {
    h['access-control-allow-origin'] = CORS_ORIGIN;
    h['access-control-allow-methods'] = 'GET,POST,OPTIONS';
    h['access-control-allow-headers'] = 'content-type,x-done-admin';
    h.vary = 'Origin';
  }
  return h;
}
function json(res, code, obj, extra = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(code, baseHeaders({
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...extra,
  }));
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let overflow = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { overflow = true; return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (overflow) return reject(Object.assign(new Error('body_too_large'), { status: 413 }));
      if (!size) return resolve({});
      let parsed;
      try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { return reject(Object.assign(new Error('invalid_json'), { status: 400 })); }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return reject(Object.assign(new Error('invalid_json_body'), { status: 400 }));
      }
      resolve(parsed);
    });
    req.on('error', (e) => reject(Object.assign(e, { status: 400 })));
  });
}

/* Límite de tasa simple por IP para los POST (evita inflar jobs.json). */
const buckets = new Map();
function rateLimited(ip, limit = 120, windowMs = 60000) {
  const now = Date.now();
  const b = buckets.get(ip);
  if (!b || now > b.reset) { buckets.set(ip, { count: 1, reset: now + windowMs }); return false; }
  b.count++;
  if (buckets.size > 5000) for (const [k, v] of buckets) if (now > v.reset) buckets.delete(k);
  return b.count > limit;
}

/* ---------------- estáticos ---------------- */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.xml': 'application/xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
};
function serveStatic(res, pathname) {
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  const full = path.resolve(SITE_DIR, rel);
  if (full !== SITE_DIR && !full.startsWith(SITE_DIR + path.sep)) return json(res, 403, { error: 'forbidden' });
  let stat;
  try { stat = fs.statSync(full); } catch { return json(res, 404, { error: 'not_found' }); }
  if (!stat.isFile()) return json(res, 404, { error: 'not_found' });
  const ext = path.extname(full).toLowerCase();
  const isHtml = ext === '.html';
  const body = fs.readFileSync(full);
  res.writeHead(200, baseHeaders({
    'content-type': MIME[ext] || 'application/octet-stream',
    'content-length': body.length,
    'cache-control': isHtml ? 'no-cache' : 'public, max-age=3600',
    ...(isHtml ? {
      'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'",
    } : {}),
  }));
  res.end(body);
}

/* ---------------- relayer ---------------- */
let chainQueue = Promise.resolve();
function serialized(fn) {
  const run = chainQueue.then(fn, fn);
  chainQueue = run.then(() => {}, () => {});
  return run;
}
async function relayerSend(to, value, data, gasLimit) {
  return serialized(async () => {
    const nonce = Number(BigInt(await chain.getTxCount(RELAYER)));
    const fees = await chain.gasFees();
    const raw = signTx1559({
      chainId: chain.CHAIN_ID, nonce,
      maxPriorityFeePerGas: fees.maxPriorityFeePerGas, maxFeePerGas: fees.maxFeePerGas,
      gasLimit, to, value, data,
    }, RELAYER_KEY);
    const hash = await chain.sendRawTx(raw);
    const receipt = await chain.waitReceipt(hash);
    if (receipt.status !== '0x1') throw new Error('relayer tx reverted: ' + hash);
    return hash;
  });
}

/* ---------------- recibos ---------------- */
function receiptHashFor(job, kind) {
  return '0x' + keccak256(Buffer.from(JSON.stringify({
    kind,
    job: job.id,
    item: job.item,
    amount: job.amountMicro,
    payer: job.wallet,
    payTx: kind === 'pay' ? (job.payTx || null) : null,
    refundTx: kind === 'refund' ? (job.refundTx || null) : null,
    ts: kind === 'refund' ? job.refundedAt : job.paidAt,
  }))).toString('hex');
}
async function anchor(job, kind) {
  const hash = receiptHashFor(job, kind);
  if (kind === 'pay') job.receiptHash = hash; else job.refundHash = hash;
  if (!RELAYER) {
    if (kind === 'pay') job.anchor = 'pending_relayer'; else job.refundAnchor = 'pending_relayer';
    return null;
  }
  const data = ANCHOR_PREFIX + ANCHOR_KIND[kind] + hash.slice(2);
  const tx = await relayerSend(RELAYER, 0n, data, 40000n);
  if (kind === 'pay') { job.anchorTx = tx; job.anchor = 'anchored'; }
  else { job.refundAnchorTx = tx; job.refundAnchor = 'anchored'; }
  return tx;
}

/* ---------------- liquidación y entrega ---------------- */
let relayerGas = { at: 0, funded: false, balance: '0', error: null };
async function relayerStatus() {
  if (!RELAYER) return { funded: false, balance: '0', error: 'no_relayer' };
  if (Date.now() - relayerGas.at < 30000) return relayerGas;
  try {
    const raw = await chain.rpc('eth_getBalance', [RELAYER, 'latest']);
    const wei = BigInt(raw);
    relayerGas = { at: Date.now(), funded: wei > 0n, balance: wei.toString(), error: null };
  } catch (e) {
    relayerGas = { at: Date.now(), funded: false, balance: '0', error: e.message };
  }
  return relayerGas;
}

/* Un trabajo pagado siempre tiene recibo, aunque el ancla haya fallado o no
   se haya ejecutado (p. ej. liquidación manual). Se deriva del propio job. */
function ensureReceipt(job) {
  if (!job) return job;
  const paid = job.paidAt || job.payTx || job.paymentMethod === 'credit';
  if (paid && !job.receiptHash) {
    job.receiptHash = receiptHashFor(job, 'pay');
    if (!job.anchor) job.anchor = 'pending_anchor';
    store.putJob(job);
    log('receipt_backfilled', { job: job.id });
  }
  return job;
}

async function runAfterPaid(job) {
  try {
    await anchor(job, 'pay');
  } catch (e) {
    job.anchor = 'failed';
    job.anchorError = e.message;
    log('anchor_failed', { job: job.id, error: e.message });
  }

  let out;
  try {
    out = await catalog.execute(job);
  } catch (e) {
    job.status = 'refund_pending';
    job.refundReason = e.message;
    job.refundedAt = null;
    log('provider_failed', { job: job.id, error: e.message });
    store.putJob(job);
    return job;
  }

  if (out && out.delivered) {
    const imageBranch = (job.item === 'image' && catalog.providers.image !== 'stub')
      || (job.item === 'image-pro' && (catalog.providers.fal || catalog.providers.openrouter));
    if (imageBranch) {
      try {
        job.output = await saveImageArtifact(job);
      } catch (e) {
        job.status = 'refund_pending';
        job.refundReason = e.message;
        job.refundedAt = null;
        log('artifact_failed', { job: job.id, error: e.message });
        store.putJob(job);
        return job;
      }
    } else if (job.item === 'model-3d' && catalog.model3dAvailable()) {
      try {
        job.output = await saveModelArtifact(job);
      } catch (e) {
        job.status = 'refund_pending';
        job.refundReason = e.message;
        job.refundedAt = null;
        log('artifact_failed', { job: job.id, error: e.message });
        store.putJob(job);
        return job;
      }
    } else if (catalog.MEDIA_ITEMS.has(job.item) && catalog.mediaReadyFor(job.item)) {
      try {
        job.output = await saveMediaArtifact(job);
      } catch (e) {
        job.status = 'refund_pending';
        job.refundReason = e.message;
        job.refundedAt = null;
        log('artifact_failed', { job: job.id, error: e.message });
        store.putJob(job);
        return job;
      }
    } else {
      job.output = out.output === undefined ? null : out.output;
    }
    if (!job.output) {
      job.status = 'paid_pending_provider';
    } else {
      job.status = 'delivered';
      job.deliveredAt = nowS();
    }
  } else {
    job.status = 'paid_pending_provider';
  }
  store.putJob(job);
  return job;
}

/* ---------------- artefactos entregados ---------------- */
const PUBLIC_URL = String(process.env.DONE_PUBLIC_URL || 'https://done.systems').replace(/\/+$/, '');
const FILES_DIR = path.join(process.env.DONE_DATA_DIR || path.join(__dirname, 'data'), 'files');
const EXT_BY_TYPE = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif', 'model/gltf-binary': '.glb', 'model/gltf+json': '.gltf' };

/* Guarda los bytes que entrega el proveedor y devuelve una URL nuestra.
   El receptor nunca ve la URL del upstream (que puede llevar el prompt). */
/* Modelo 3D: descarga el GLB del proveedor y lo sirve desde el counter. */
async function saveModelArtifact(job) {
  const { bytes, type } = await catalog.modelBytes(job);
  if (!bytes || !bytes.length) throw new Error('empty_artifact');
  const ext = /gltf\+json/.test(String(type)) ? '.gltf' : '.glb';
  fs.mkdirSync(FILES_DIR, { recursive: true });
  fs.writeFileSync(path.join(FILES_DIR, job.id + ext), bytes);
  return PUBLIC_URL + '/f/' + job.id + ext;
}

async function saveImageArtifact(job) {
  const { bytes, type } = await catalog.imageBytes(job.prompt, job.item === 'image-pro');
  if (!bytes || !bytes.length) throw new Error('empty_artifact');
  const ext = EXT_BY_TYPE[String(type).split(';')[0].trim()] || '.png';
  fs.mkdirSync(FILES_DIR, { recursive: true });
  const name = job.id + ext;
  fs.writeFileSync(path.join(FILES_DIR, name), bytes);
  return PUBLIC_URL + '/f/' + name;
}

/* video / voz / quitar fondo / escalar: descarga los bytes del proveedor y
   los sirve desde el counter con la extensión correcta. */
function mediaExtFor(item, type) {
  const t = String(type || '').split(';')[0].trim().toLowerCase();
  if (item === 'video-5s') return '.mp4';
  if (item === 'voice') return t.includes('wav') ? '.wav' : (t.includes('mpeg') || t.includes('mp3')) ? '.mp3' : '.mp3';
  if (t.includes('jpeg') || t.includes('jpg')) return '.jpg';
  if (t.includes('webp')) return '.webp';
  return '.png';
}

async function saveMediaArtifact(job) {
  const { bytes, type } = await catalog.mediaBytes(job.item, job);
  if (!bytes || !bytes.length) throw new Error('empty_artifact');
  const ext = mediaExtFor(job.item, type);
  fs.mkdirSync(FILES_DIR, { recursive: true });
  const name = job.id + ext;
  fs.writeFileSync(path.join(FILES_DIR, name), bytes);
  return PUBLIC_URL + '/f/' + name;
}

function serveArtifact(res, name) {
  if (!/^job_[0-9a-f]{16}\.(png|jpg|jpeg|webp|gif|glb|gltf|mp4|mp3|wav)$/.test(name)) {
    return json(res, 404, { error: 'not_found' });
  }
  const full = path.join(FILES_DIR, name);
  if (!fs.existsSync(full)) return json(res, 404, { error: 'not_found' });
  const body = fs.readFileSync(full);
  const ext = path.extname(name).toLowerCase();
  res.writeHead(200, baseHeaders({
    'content-type': MIME[ext] || 'application/octet-stream',
    'content-length': body.length,
    'cache-control': 'public, max-age=31536000, immutable',
  }));
  res.end(body);
}

/* ---------------- endpoints ---------------- */
async function quote(req, res, itemId) {
  const item = catalog.get(itemId);
  if (!item) return json(res, 404, { error: 'unknown_job' });
  if (!TREASURY) return json(res, 503, { error: 'treasury_not_configured' });
  /* Sin proveedor no se cobra: mejor un 503 claro que un pago sin entrega. */
  if (!catalog.availableFor(item.id)) {
    return json(res, 503, {
      error: 'provider_unavailable',
      item: item.id,
      note: 'This job has no provider configured yet, so nothing can be charged. Try image or image-pro.',
    });
  }

  const body = await readBody(req);
  const wallet = String(body.wallet || '').toLowerCase();
  if (!isAddr(wallet)) return json(res, 400, { error: 'bad_wallet' });
  const rawPrompt = body.prompt !== undefined ? body.prompt : body.brief;
  const parsed = catalog.parsePrompt(rawPrompt);
  /* model-3d / remove-bg / upscale se construyen desde una imagen; video-5s
     la acepta como entrada opcional (texto o imagen). */
  const NEEDS_IMAGE = new Set(['remove-bg', 'upscale']);
  let sourceImage = null;
  if (NEEDS_IMAGE.has(item.id)) {
    const rawImage = String(body.image || '').trim();
    if (!/^https?:\/\/\S+$/i.test(rawImage)) {
      return json(res, 400, {
        error: 'image_required',
        item: item.id,
        note: item.id + ' needs a public image: { "image": "https://…" }',
      });
    }
    sourceImage = rawImage;
  } else if (item.id === 'video-5s' && body.image !== undefined && body.image !== null) {
    const rawImage = String(body.image).trim();
    if (/^https?:\/\/\S+$/i.test(rawImage)) sourceImage = rawImage;
  }
  if (parsed.error) {
    return json(res, 400, {
      error: parsed.error,
      max_prompt: catalog.MAX_PROMPT,
      hint: 'Send "prompt" with what you want generated, up to ' + catalog.MAX_PROMPT + ' characters.',
    });
  }
  if (item.requiresPrompt && !parsed.text) {
    return json(res, 400, {
      error: 'prompt_required',
      item: item.id,
      max_prompt: catalog.MAX_PROMPT,
      hint: 'This job generates something from a description: send "prompt" (max ' + catalog.MAX_PROMPT + ' characters).',
    });
  }

  if (store.spentToday(wallet) + item.priceMicro > CAP_MICRO) {
    return json(res, 429, { error: 'daily_cap_exceeded', cap_usdg: usdg(CAP_MICRO) });
  }

  store.prune();
  const job = {
    id: 'job_' + crypto.randomBytes(8).toString('hex'),
    item: item.id,
    wallet,
    prompt: parsed.text,
    image: sourceImage,
    amountMicro: item.priceMicro.toString(),
    status: 'quoted',
    createdAt: nowS(),
    expiresAt: nowS() + QUOTE_TTL_S,
    paidAt: null, payTx: null,
    receiptHash: null, anchorTx: null, anchor: null,
    output: null, deliveredAt: null,
    refundTx: null, refundHash: null, refundAnchorTx: null, refundReason: null, refundedAt: null,
  };
  store.putJob(job);

  const amount = job.amountMicro;
  return json(res, 402, {
    x402Version: 1,
    job_id: job.id,
    status: job.status,
    resource: '/api/jobs/' + item.id,
    description: item.delivers,
    expires_at: job.expiresAt,
    accepts: [
      {
        scheme: 'exact',
        network: 'eip155:' + chain.CHAIN_ID,
        asset: chain.USDG,
        payTo: TREASURY,
        maxAmountRequired: amount,
        amount,
        maxTimeoutSeconds: QUOTE_TTL_S,
        extra: { name: chain.USDG_DOMAIN.name, version: chain.USDG_DOMAIN.version, type: 'TransferWithAuthorization' },
      },
      {
        scheme: 'transfer',
        network: 'eip155:' + chain.CHAIN_ID,
        asset: chain.USDG,
        payTo: TREASURY,
        maxAmountRequired: amount,
        amount,
        extra: { note: 'Send at least the quoted amount to payTo, then POST the tx hash to /pay with method "transfer".' },
      },
    ],
  });
}

async function pay(req, res, jobId) {
  const job = store.getJob(jobId);
  if (!job) return json(res, 404, { error: 'unknown_job' });
  if (job.status !== 'quoted') return json(res, 409, { error: 'job_not_quotable', status: job.status });
  if (nowS() > job.expiresAt) {
    job.status = 'expired';
    store.putJob(job);
    return json(res, 410, { error: 'quote_expired' });
  }

  /* Reclamo sincrónico: sin esto, dos POST /pay concurrentes con
     autorizaciones distintas liquidaban dos veces el mismo trabajo. */
  job.status = 'paying';
  store.putJob(job);
  try {
    return await payClaimed(req, res, job);
  } finally {
    if (job.status === 'paying') {
      job.status = nowS() > job.expiresAt ? 'expired' : 'quoted';
      store.putJob(job);
    }
  }
}

async function payClaimed(req, res, job) {
  const body = await readBody(req);
  const amount = BigInt(job.amountMicro);

  if (body.method === 'transfer') {
    const txHash = String(body.txHash || '').toLowerCase();
    if (!isHex32(txHash)) return json(res, 400, { error: 'bad_tx_hash' });
    if (!store.claimTx(txHash, job.id)) return json(res, 409, { error: 'tx_already_used' });
    if (!store.authorizeSpend(job.wallet, amount, CAP_MICRO)) {
      store.releaseTx(txHash);
      return json(res, 429, { error: 'daily_cap_exceeded', cap_usdg: usdg(CAP_MICRO) });
    }
    let verified;
    try {
      verified = await chain.verifyTransferTx(txHash, { from: job.wallet, to: TREASURY, minValue: amount });
    } catch (e) {
      store.releaseTx(txHash);
      store.releaseSpend(job.wallet, amount);
      return json(res, 502, { error: 'rpc_unavailable', reason: e.message });
    }
    if (!verified.ok) {
      store.releaseTx(txHash);
      store.releaseSpend(job.wallet, amount);
      return json(res, 402, { error: 'payment_not_verified', reason: verified.reason });
    }
    job.payTx = txHash;
    job.paidAt = nowS();
    store.commitSpend(job.wallet, amount);
  } else if (body.method === 'signature') {
    const a = body.authorization || {};
    const sig = body.signature || {};
    const from = String(a.from || '').toLowerCase();
    const to = String(a.to || '').toLowerCase();
    const value = uint(a.value);
    const validAfter = uint(a.validAfter);
    const validBefore = uint(a.validBefore);
    const nonce = String(a.nonce || '').toLowerCase();
    const v = Number(sig.v);
    const r = String(sig.r || '');
    const s = String(sig.s || '');

    if (!isAddr(from) || from !== job.wallet) return json(res, 400, { error: 'from_mismatch' });
    if (!isAddr(to) || to !== TREASURY) return json(res, 400, { error: 'to_mismatch' });
    if (value === null || value !== amount) return json(res, 400, { error: 'amount_mismatch' });
    if (validAfter === null) return json(res, 400, { error: 'bad_valid_after' });
    if (validBefore === null || validBefore <= BigInt(nowS())) return json(res, 400, { error: 'authorization_expired' });
    if (!isHex32(nonce)) return json(res, 400, { error: 'bad_nonce' });
    if (!(v === 27 || v === 28 || v === 0 || v === 1) || !isHex32(r) || !isHex32(s)) {
      return json(res, 400, { error: 'bad_signature_shape' });
    }
    /* low-s: un s alto revienta en la mayoría de los ERC-20 (OZ) y quemaría
       gas del relayer. Se rechaza antes de reservar nada. */
    const SECP_N = BigInt('0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141');
    if (uint(s) > SECP_N / 2n) return json(res, 400, { error: 'high_s_signature' });
    if (store.nonceUsed(nonce)) return json(res, 409, { error: 'nonce_already_used' });
    if (!store.claimNonce(nonce, job.id)) return json(res, 409, { error: 'nonce_already_used' });
    if (!store.authorizeSpend(job.wallet, amount, CAP_MICRO)) {
      store.releaseNonce(nonce);
      return json(res, 429, { error: 'daily_cap_exceeded', cap_usdg: usdg(CAP_MICRO) });
    }
    let usedOnchain;
    try {
      usedOnchain = await chain.authorizationState(from, nonce);
    } catch (e) {
      store.releaseNonce(nonce);
      store.releaseSpend(job.wallet, amount);
      return json(res, 502, { error: 'rpc_unavailable', reason: e.message });
    }
    if (usedOnchain) {
      store.releaseNonce(nonce);
      store.releaseSpend(job.wallet, amount);
      return json(res, 409, { error: 'nonce_used_onchain' });
    }

    const digest = chain.twaDigest({ from, to, value, validAfter, validBefore, nonce });
    let signer;
    try {
      signer = recoverFromDigest(digest, v, r, s).toLowerCase();
    } catch (e) {
      store.releaseNonce(nonce);
      store.releaseSpend(job.wallet, amount);
      return json(res, 400, { error: 'bad_signature', reason: e.message });
    }
    if (signer !== from) {
      store.releaseNonce(nonce);
      store.releaseSpend(job.wallet, amount);
      return json(res, 402, { error: 'signer_mismatch' });
    }

    if (!RELAYER) {
      store.releaseSpend(job.wallet, amount); // nada se cobró: no hay liquidación
      job.status = 'verified_unsettled';
      job.authorization = a;
      store.putJob(job);
      log('verified_unsettled', { job: job.id, item: job.item, amount: usdg(job.amountMicro) });
      return json(res, 202, {
        job_id: job.id,
        status: job.status,
        note: 'Signature verified and reserved. No relayer configured, so nothing was settled or charged.',
      });
    }

    const gas = await relayerStatus();
    if (!gas.funded) {
      store.releaseNonce(nonce);
      store.releaseSpend(job.wallet, amount);
      log('relayer_unfunded', { job: job.id });
      return json(res, 503, {
        error: 'relayer_unfunded',
        relayer: RELAYER,
        note: 'The relayer wallet has no gas on Robinhood Chain, so nothing was settled and nothing was charged. Send native gas to it and retry with the same quote.',
      });
    }

    let txHash;
    try {
      const data = chain.transferWithAuthorizationData({
        from, to, value, validAfter, validBefore, nonce, v, r, s,
      });
      txHash = await relayerSend(chain.USDG, 0n, data, 120000n);
    } catch (e) {
      store.releaseNonce(nonce);
      store.releaseSpend(job.wallet, amount);
      log('settlement_failed', { job: job.id, error: e.message });
      return json(res, 502, { error: 'settlement_failed', reason: e.message });
    }
    job.payTx = txHash;
    job.paidAt = nowS();
    store.commitSpend(job.wallet, amount);
  } else if (body.method === 'credit') {
    if (!CREDITS_ENABLED) {
      return json(res, 501, { error: 'phase_2_not_live', note: 'Work credits ship in phase 2; the counter charges USDG today.' });
    }
    const red = credits.redeem(job.wallet, amount, job.id);
    if (!red.ok) return json(res, 402, { error: 'insufficient_credit', balance_micro: red.balance });
    job.paymentMethod = 'credit';
    job.paidAt = nowS();
  } else {
    return json(res, 400, { error: 'unknown_method', methods: ['signature', 'transfer', 'credit'] });
  }

  job.status = 'paid';
  if (!job.paymentMethod) job.paymentMethod = 'usdg';
  if (job.paymentMethod !== 'credit') {
    credits.recordRevenue({ job: job.id, wallet: job.wallet, amountMicro: amount, kind: 'pay', item: job.item });
  }
  store.putJob(job);
  log('paid', { job: job.id, item: job.item, amount: usdg(job.amountMicro), method: body.method });

  /* Entrega con espera corta: si termina rápido (imagen, fakes), responde
     delivered; si tarda (video ~4 min), responde 'paid' al instante y el cliente
     hace poll a /api/jobs/:id mientras la entrega sigue en segundo plano. */
  const delivery = runAfterPaid(job);
  const doneQuickly = await Promise.race([
    delivery.then(() => true, () => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 15000)),
  ]);
  if (!doneQuickly) {
    delivery.catch((e) => log('delivery_bg_failed', { job: job.id, error: e.message }));
  }

  return json(res, 200, {
    job_id: job.id,
    status: job.status,
    payment_method: job.paymentMethod,
    output: job.status === 'delivered' ? (job.output === undefined ? null : job.output) : null,
    receipt: {
      hash: job.receiptHash,
      anchor_tx: job.anchorTx,
      anchor: job.anchor,
      pay_tx: job.payTx,
    },
  });
}

/* Endpoints de operador (deshabilitados si no hay DONE_ADMIN_TOKEN). */
function adminAllowed(req) {
  if (!ADMIN_TOKEN) return false;
  const given = String(req.headers['x-done-admin'] || '');
  const a = Buffer.from(given);
  const b = Buffer.from(ADMIN_TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/* Registra una quema manual (no mueve fondos): queda en el feed con su recibo. */
async function adminBurn(req, res) {
  const body = await readBody(req);
  let amount = 0n;
  try { amount = BigInt(String(body.amount_micro || 0)); } catch { amount = 0n; }
  if (amount <= 0n) return json(res, 400, { error: 'bad_amount' });
  const txHash = String(body.tx_hash || '').toLowerCase();
  if (!isHex32(txHash)) return json(res, 400, { error: 'bad_tx_hash' });
  /* Regla permanente: al feed solo entran eventos reales con hash verificable.
     Un hash de relleno (0x1111…, 0x0000…) es una prueba, no una quema. */
  if (/^(.)\1{63}$/.test(txHash.slice(2))) return json(res, 400, { error: 'placeholder_tx_hash' });
  if (store.allBurns().some((b) => b.tx_hash === txHash)) return json(res, 409, { error: 'burn_already_recorded' });
  const entry = {
    kind: 'burn',
    id: 'burn_' + crypto.randomBytes(8).toString('hex'),
    amount_micro: amount.toString(),
    amount_usdg: usdg(amount),
    tx_hash: txHash,
    note: String(body.note || '').slice(0, 200) || null,
    at: Math.floor(Date.now() / 1000),
  };
  store.addBurn(entry);
  log('burn_recorded', { amount_usdg: entry.amount_usdg, tx: txHash });
  return json(res, 200, entry);
}

async function adminSettle(req, res) {
  const body = await readBody(req);
  const job = store.getJob(String(body.job_id || ''));
  if (!job) return json(res, 404, { error: 'unknown_job' });
  if (job.status !== 'verified_unsettled') return json(res, 409, { error: 'job_not_settleable', status: job.status });
  const txHash = String(body.txHash || '').toLowerCase();
  if (!isHex32(txHash)) return json(res, 400, { error: 'bad_tx_hash' });
  if (store.txUsed(txHash)) return json(res, 409, { error: 'tx_already_used' });
  if (!store.claimTx(txHash, job.id)) return json(res, 409, { error: 'tx_already_used' });
  const amount = BigInt(job.amountMicro);
  if (!store.authorizeSpend(job.wallet, amount, CAP_MICRO)) {
    store.releaseTx(txHash);
    return json(res, 429, { error: 'daily_cap_exceeded', cap_usdg: usdg(CAP_MICRO) });
  }
  const verified = await chain.verifyTransferTx(txHash, { from: job.wallet, to: TREASURY, minValue: amount });
  if (!verified.ok) {
    store.releaseTx(txHash);
    store.releaseSpend(job.wallet, amount);
    return json(res, 402, { error: 'payment_not_verified', reason: verified.reason });
  }
  store.commitSpend(job.wallet, amount);
  job.payTx = txHash;
  job.paidAt = nowS();
  job.status = 'paid';
  store.putJob(job);
  await runAfterPaid(job);
  return json(res, 200, { job_id: job.id, status: job.status, receipt: { hash: job.receiptHash, anchor_tx: job.anchorTx, anchor: job.anchor } });
}

async function adminDeliver(req, res) {
  const body = await readBody(req);
  const job = store.getJob(String(body.job_id || ''));
  if (!job) return json(res, 404, { error: 'unknown_job' });
  if (!['paid', 'paid_pending_provider'].includes(job.status)) {
    return json(res, 409, { error: 'job_not_deliverable', status: job.status });
  }
  job.status = 'delivered';
  job.output = body.output === undefined ? null : body.output;
  job.deliveredAt = nowS();
  store.putJob(job);
  log('delivered_manual', { job: job.id });
  return json(res, 200, { job_id: job.id, status: job.status });
}

async function adminRefund(req, res) {
  const body = await readBody(req);
  const job = store.getJob(String(body.job_id || ''));
  if (!job) return json(res, 404, { error: 'unknown_job' });
  if (!['paid', 'paid_pending_provider', 'refund_pending'].includes(job.status)) {
    return json(res, 409, { error: 'job_not_refundable', status: job.status });
  }
  const txHash = String(body.txHash || '').toLowerCase();
  if (!isHex32(txHash)) return json(res, 400, { error: 'bad_tx_hash' });
  if (store.txUsed(txHash)) return json(res, 409, { error: 'tx_already_used' });
  if (!store.claimTx(txHash, job.id)) return json(res, 409, { error: 'tx_already_used' });
  const amount = BigInt(job.amountMicro);
  const verified = await chain.verifyTransferTx(txHash, { from: TREASURY, to: job.wallet, minValue: amount });
  if (!verified.ok) {
    store.releaseTx(txHash);
    return json(res, 402, { error: 'refund_not_verified', reason: verified.reason });
  }
  job.refundTx = txHash;
  job.refundedAt = nowS();
  job.status = 'refunded';
  credits.recordRevenue({ job: job.id, wallet: job.wallet, amountMicro: job.amountMicro, kind: 'refund', item: job.item });
  store.putJob(job);
  try { await anchor(job, 'refund'); } catch (e) { job.refundAnchor = 'failed'; job.anchorError = e.message; }
  store.putJob(job);
  log('refunded', { job: job.id, tx: txHash });
  return json(res, 200, {
    job_id: job.id, status: job.status,
    refund: { tx: job.refundTx, hash: job.refundHash, anchor_tx: job.refundAnchorTx },
  });
}

/* ---------------- router ---------------- */
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    const ip = req.socket.remoteAddress || '?';

    if (req.method === 'OPTIONS') {
      res.writeHead(204, baseHeaders());
      return res.end();
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (p.startsWith('/api/') && rateLimited(ip)) {
        return json(res, 429, { error: 'rate_limited' }, { 'retry-after': '60' });
      }
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      if (p === '/api/health') {
        const gas = await relayerStatus();
        return json(res, 200, {
          ok: true,
          version: VERSION,
          service: 'DONE · job counter (x402 pay layer)',
          chain: chain.CHAIN_ID,
          asset: chain.USDG,
          treasury: TREASURY || null,
          treasury_configured: Boolean(TREASURY),
          relayer: RELAYER,
          relayer_address: RELAYER || null,
          relayer_funded: gas.funded,
          mode: RELAYER ? (gas.funded ? 'settle' : 'settle_unfunded') : 'verify-only',
          daily_cap_usdg: usdg(CAP_MICRO),
          quote_ttl_s: QUOTE_TTL_S,
          provider: (catalog.providers.image && catalog.providers.image !== 'stub') ? 'on' : 'off',
          provider_3d: catalog.providers.model3d ? 'on' : 'off',
          providers: {
            image: Boolean(catalog.providers.image && catalog.providers.image !== 'stub'),
            video: Boolean(catalog.providers.video),
            voice: Boolean(catalog.providers.voice),
            remove_bg: Boolean(catalog.providers.remove_bg),
            upscale: Boolean(catalog.providers.upscale),
            webhook: Boolean(PROVIDER),
          },
          token: { ca: TOKEN_CA },
          credits: { enabled: CREDITS_ENABLED, share_bps: credits.SHARE_BPS, epoch_days: 7, vault: process.env.DONE_VAULT_ADDRESS || null },
          admin_api: Boolean(ADMIN_TOKEN),
        });
      }
      if (p === '/api/jobs') return json(res, 200, { jobs: catalog.publicCatalog() });

      let m;
      if ((m = p.match(/^\/api\/jobs\/([\w-]+)$/))) {
        const job = ensureReceipt(store.getJob(m[1]));
        if (!job) return json(res, 404, { error: 'unknown_job' });
        return json(res, 200, {
          job_id: job.id, item: job.item, status: job.status,
          amount_usdg: usdg(job.amountMicro),
          payment_method: job.paymentMethod || 'usdg',
          created_at: job.createdAt, expires_at: job.expiresAt,
          paid_at: job.paidAt, delivered_at: job.deliveredAt,
          receipt: job.receiptHash ? '/api/receipt/' + job.id : null,
          output: job.status === 'delivered' ? job.output : null,
          refund: job.refundTx ? { tx: job.refundTx, reason: job.refundReason } : null,
        });
      }
      if (p === '/api/feed') {
        const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit') || 20)));
        const jobRows = store.allJobs()
          .filter((j) => j.paidAt || j.payTx || j.paymentMethod === 'credit')
          .map((j) => ({
            kind: 'job',
            at: j.paidAt || 0,
            job_id: j.id,
            item: j.item,
            amount_usdg: usdg(j.amountMicro),
            status: j.status,
            payment_method: j.paymentMethod || 'usdg',
            paid_at: j.paidAt || null,
            delivered_at: j.deliveredAt || null,
            receipt_hash: ensureReceipt(j).receiptHash,
            pay_tx: j.payTx || null,
            anchor_tx: j.anchorTx || null,
            anchor: j.anchor || null,
            output: j.status === 'delivered' ? j.output : null,
            refund: j.refundTx ? { tx: j.refundTx, reason: j.refundReason } : null,
          }));
        const burnRows = store.allBurns().map((b) => ({
          kind: 'burn',
          at: b.at || 0,
          burn_id: b.id,
          amount_usdg: b.amount_usdg,
          tx_hash: b.tx_hash,
          note: b.note || null,
          recorded_at: b.at || null,
        }));
        const feed = [...jobRows, ...burnRows]
          .sort((a, b) => (b.at || 0) - (a.at || 0))
          .slice(0, limit);
        return json(res, 200, { feed, count: feed.length });
      }
      if (p.match(/^\/api\/me\/(0x[0-9a-fA-F]{40})$/)) {
        const w = p.split('/').pop().toLowerCase();
        const files = store.allJobs()
          .filter((j) => String(j.wallet || '').toLowerCase() === w && j.output && j.status === 'delivered')
          .sort((a, b) => (b.deliveredAt || 0) - (a.deliveredAt || 0))
          .slice(0, 50)
          .map((j) => ({
            job_id: j.id,
            item: j.item,
            amount_usdg: usdg(j.amountMicro),
            output: j.output,
            delivered_at: j.deliveredAt || null,
            receipt_hash: ensureReceipt(j).receiptHash,
          }));
        return json(res, 200, { wallet: w, count: files.length, files });
      }
      if (p === '/api/credits/epochs') {
        if (!CREDITS_ENABLED) return json(res, 501, { error: 'phase_2_not_live' });
        return json(res, 200, { epochs: credits.epochList() });
      }
      if ((m = p.match(/^\/api\/credits\/(0x[0-9a-fA-F]{40})$/))) {
        if (!CREDITS_ENABLED) return json(res, 501, { error: 'phase_2_not_live' });
        return json(res, 200, credits.summary(m[1]));
      }
      if ((m = p.match(/^\/api\/receipt\/([\w-]+)$/))) {
        const job = ensureReceipt(store.getJob(m[1]));
        if (!job || !job.receiptHash) return json(res, 404, { error: 'no_receipt' });
        return json(res, 200, {
          job_id: job.id, item: job.item, amount_usdg: usdg(job.amountMicro),
          payer: job.wallet, status: job.status,
          payment_method: job.paymentMethod || 'usdg',
          pay_tx: job.payTx, receipt_hash: job.receiptHash,
          anchor_tx: job.anchorTx, anchor: job.anchor,
          delivered_at: job.deliveredAt,
          output: job.status === 'delivered' ? (job.output === undefined ? null : job.output) : null,
          refund: job.refundTx ? { tx: job.refundTx, hash: job.refundHash, anchor_tx: job.refundAnchorTx, anchor: job.refundAnchor || null, reason: job.refundReason } : null,
          verify: 'Find anchor_tx on the explorer: input data is 0x444f4e45 + 01 (pay) or 02 (refund) + receipt_hash.',
        });
      }
    }

    if (req.method === 'POST') {
      let m;
      if ((m = p.match(/^\/api\/jobs\/([\w-]+)\/quote$/))) return await quote(req, res, m[1]);
      if ((m = p.match(/^\/api\/jobs\/([\w-]+)\/pay$/))) return await pay(req, res, m[1]);

      /* fase 2 — apagado salvo DONE_CREDITS_ENABLED=1 */
      if (p === '/api/staking/stake' || p === '/api/staking/unstake' || p === '/api/credits/claim') {
        if (!CREDITS_ENABLED) return json(res, 501, { error: 'phase_2_not_live' });
        const body = await readBody(req);
        if (p === '/api/staking/stake') {
          const v = await staking.verifyAttestation(body);
          if (!v.ok) {
            const code = v.error === 'insufficient_token_balance' ? 402 : v.error === 'token_not_configured' ? 503 : 401;
            return json(res, code, { error: v.error, balance: v.balance, required: v.required });
          }
          const r = credits.stake(body.wallet, v.amount.toString());
          return r.ok ? json(res, 200, { ok: true, staked: v.amount.toString(), token_balance: v.balance.toString(), position: r.position }) : json(res, 400, r);
        }
        if (p === '/api/staking/unstake') {
          const r = credits.unstake(body.wallet);
          return r.ok ? json(res, 200, r) : json(res, 409, { error: r.error });
        }
        const r = credits.claim(body.wallet, body.epoch);
        return r.ok ? json(res, 200, r) : json(res, 409, { error: r.error });
      }

      if (p.startsWith('/api/admin/')) {
        if (!adminAllowed(req)) return json(res, 404, { error: 'not_found' });
        if (p === '/api/admin/settle') return await adminSettle(req, res);
        if (p === '/api/admin/deliver') return await adminDeliver(req, res);
        if (p === '/api/admin/refund') return await adminRefund(req, res);
        if (p === '/api/admin/burn') return await adminBurn(req, res);
        if (p === '/api/admin/redeliver') {
          const body = await readBody(req);
          const job = store.getJob(String(body.job_id || ''));
          if (!job) return json(res, 404, { error: 'unknown_job' });
          if (!['paid', 'paid_pending_provider'].includes(job.status)) {
            return json(res, 409, { error: 'job_not_redeliverable', status: job.status });
          }
          await runAfterPaid(job);
          store.putJob(job);
          return json(res, 200, {
            job_id: job.id, status: job.status,
            output: job.output || null,
            receipt_hash: job.receiptHash || null,
          });
        }
        if (p === '/api/admin/credits/close-epoch') {
          if (!CREDITS_ENABLED) return json(res, 501, { error: 'phase_2_not_live' });
          const win = credits.previewWindow();
          if (BigInt(win.revenue_micro) === 0n) {
            return json(res, 409, { error: 'nothing_to_close', revenue_micro: win.revenue_micro, window: win });
          }
          const closeBody = await readBody(req);
          if (!closeBody.force && nowS() < win.end) {
            return json(res, 409, { error: 'window_open', closes_at: win.end, window: win });
          }
          const balances = {};
          for (const w of credits.stakers()) {
            try { balances[w] = (await staking.balanceOf(w)).toString(); } catch (e) { /* sin saldo verificable */ }
          }
          return json(res, 200, { epoch: credits.closeEpoch(balances) });
        }
      }
    }

    if (p.startsWith('/api/')) return json(res, 404, { error: 'not_found' });

    if (req.method === 'GET' || req.method === 'HEAD') {
      const art = p.match(/^\/f\/([\w.-]+)$/);
      if (art) return serveArtifact(res, art[1]);
      if (p === '/' || p === '/index.html' || p === '/docs.html' || p === '/whitepaper.html' || p.startsWith('/assets/')) {
        return serveStatic(res, p);
      }
      return serveStatic(res, p);
    }

    return json(res, 405, { error: 'method_not_allowed' });
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) console.error(new Date().toISOString(), 'ERROR', e.stack || e.message);
    return json(res, status, { error: status === 500 ? 'internal' : e.message, ...(status === 500 ? { reason: e.message } : {}) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`DONE v${VERSION} · :${PORT} · treasury ${TREASURY || 'SIN CONFIGURAR'} · relayer ${RELAYER || 'no (verify-only)'} · cap ${usdg(CAP_MICRO)} USDG/día · provider ${PROVIDER ? 'webhook' : 'stub'}`);
});

module.exports = { server };














