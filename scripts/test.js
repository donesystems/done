'use strict';
/* DONE · pruebas de humo y de seguridad.
   Cubre: criptografía contra vectores conocidos, dominio EIP-712, arranque del
   servidor, sitio estático, cotización 402, pago por firma (con un RPC falso),
   reuso de nonce, carrera de doble cobro, tope diario al liquidar, validación
   de entradas, límite de cuerpo y el flujo de reembolso.

   Uso: npm test
   No toca la cadena real: DONE_RPC_URL apunta a un nodo local falso. */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'done-test-'));
process.env.DONE_DATA_DIR = path.join(TMP, 'unit');

const ROOT = path.resolve(__dirname, '..');
const TOKEN_CA = '0x00000000000000000000000000000000000000aa';
process.env.DONE_TOKEN_CA = TOKEN_CA;
const DEFAULT_TOKEN_BALANCE = 10n ** 24n;
const tokenBalances = {};
const { keccak256, selector, topic } = require(path.join(ROOT, 'server/keccak'));
const cc = require(path.join(ROOT, 'server/crypto'));
const chain = require(path.join(ROOT, 'server/chain'));
const store = require(path.join(ROOT, 'server/store'));
const staking = require(path.join(ROOT, 'server/staking'));

let pass = 0;
let fail = 0;
const failures = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else {
    fail++; failures.push(name);
    console.log('  FAIL  ' + name + (extra === undefined ? '' : '  →  ' + JSON.stringify(extra)));
  }
}
function eq(name, got, want) { check(name, String(got).toLowerCase() === String(want).toLowerCase(), { got, want }); }

/* ---------------- 1 · criptografía ---------------- */
console.log('\n[1] criptografía y EIP-712');
eq('keccak256("")', keccak256('').toString('hex'), 'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
eq('keccak256("abc")', keccak256('abc').toString('hex'), '4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45');
eq('selector transfer', selector('transfer(address,uint256)'), '0xa9059cbb');
eq('topic Transfer', topic('Transfer(address,address,uint256)'), '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef');
const PK1 = '0x' + '1'.padStart(64, '0');
const W1 = cc.addressFromPrivate(PK1);
eq('address(priv=1)', W1, '0x7e5f4552091a69125d5dfcb7b8c2659029395bdf');
eq('DOMAIN_SEPARATOR USDG (verificado on-chain)', '0x' + chain.domainSeparator().toString('hex'),
  '0x7a3d7400b27830f4f91c2c16a082486d67c1befecaec2f53b33f1f35d5b62036');
{
  const digest = keccak256(Buffer.from('hola'));
  const sig = cc.signDigest(digest, PK1);
  const r = '0x' + sig.r.toString(16).padStart(64, '0');
  const s = '0x' + sig.s.toString(16).padStart(64, '0');
  eq('firmar → recuperar', cc.recoverFromDigest(digest, 27 + sig.yParity, r, s), W1);
  const wrong = cc.recoverFromDigest(keccak256(Buffer.from('otro')), 27 + sig.yParity, r, s);
  check('otro digest recupera OTRA dirección', wrong.toLowerCase() !== W1.toLowerCase(), { wrong });
}

/* ---------------- 2 · reservas y tope (unitario) ---------------- */
console.log('\n[2] reservas de gasto y reclamos');
const CAP = 1000000n;
const uw = '0x' + 'a'.repeat(40);
check('reserva 0.60 dentro de tope 1.00', store.authorizeSpend(uw, 600000n, CAP) === true);
check('segunda reserva 0.60 rechazada (1.20 > 1.00)', store.authorizeSpend(uw, 600000n, CAP) === false);
store.releaseSpend(uw, 600000n);
check('tras liberar, 0.40 entra', store.authorizeSpend(uw, 400000n, CAP) === true);
store.commitSpend(uw, 400000n);
check('lo cobrado aparece en spentToday', store.spentToday(uw) === 400000n);
check('0.70 más no entra con 0.40 cobrado', store.authorizeSpend(uw, 700000n, CAP) === false);
check('primer reclamo de nonce', store.claimNonce('0x' + '1'.repeat(64), 'job_a') === true);
check('segundo reclamo del mismo nonce', store.claimNonce('0x' + '1'.repeat(64), 'job_b') === false);
check('reclamo de tx', store.claimTx('0x' + '2'.repeat(64), 'job_a') === true);
check('reclamo repetido de tx', store.claimTx('0x' + '2'.repeat(64), 'job_b') === false);

/* ---------------- 3 · arranque del servidor ---------------- */
function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}
const padAddr = (a) => '0x' + a.toLowerCase().replace('0x', '').padStart(64, '0');
const padUint = (v) => BigInt(v).toString(16).padStart(64, '0');
const TRANSFER_TOPIC = topic('Transfer(address,address,uint256)');
const TREASURY = '0x2b5ad5c4795c026514f8317c7a215e218dccd6cf';
const PAYER_FOR_LOGS = W1;

/* Nodo JSON-RPC falso: respuestas mínimas que el relayer necesita. */
const rpcCalls = [];
const rpcMock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    let msg = {};
    try { msg = JSON.parse(body); } catch { /* noop */ }
    rpcCalls.push(msg.method);
    let result = null;
    if (msg.method === 'eth_getTransactionCount') result = '0x5';
    else if (msg.method === 'eth_getBalance') result = '0xde0b6b3a7640000';
    else if (msg.method === 'eth_getBlockByNumber') result = { baseFeePerGas: '0x3b9aca00' };
    else if (msg.method === 'eth_sendRawTransaction') result = '0x' + crypto.randomBytes(32).toString('hex');
    else if (msg.method === 'eth_getTransactionReceipt') {
      result = {
        status: '0x1', blockNumber: '0x10',
        logs: [
          { address: chain.USDG, topics: [TRANSFER_TOPIC, padAddr(PAYER_FOR_LOGS), padAddr(TREASURY)], data: '0x' + padUint(1000000) },
          { address: chain.USDG, topics: [TRANSFER_TOPIC, padAddr(TREASURY), padAddr(PAYER_FOR_LOGS)], data: '0x' + padUint(1000000) },
        ],
      };
    } else if (msg.method === 'eth_call') {
      const data = String((msg.params && msg.params[0] && msg.params[0].data) || '');
      if (data.startsWith('0x70a08231')) {
        const who = ('0x' + data.slice(-40)).toLowerCase();
        const bal = Object.prototype.hasOwnProperty.call(tokenBalances, who) ? tokenBalances[who] : DEFAULT_TOKEN_BALANCE;
        result = '0x' + BigInt(bal).toString(16).padStart(64, '0');
      } else {
        result = '0x' + '0'.repeat(64);
      }
    }
    const out = JSON.stringify({ jsonrpc: '2.0', id: msg.id || 1, result });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(out);
  });
});

/* Proveedor falso: entrega, salvo que el prompt diga FAIL. */
let lastProviderPrompt = null;
const providerMock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    let job = {};
    try { job = JSON.parse(body); } catch { /* noop */ }
    lastProviderPrompt = job.prompt === undefined ? null : job.prompt;
    if (String(job.prompt || '').includes('FAIL')) {
      res.writeHead(500, { 'content-type': 'text/plain' });
      return res.end('provider exploded');
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ delivered: true, output: 'https://cdn.example/' + job.job_id + '.png' }));
  });
});

/* pollinations falso: devuelve un PNG y recuerda la ruta pedida. */
let lastPolli = null;
const pollMock = http.createServer((req, res) => {
  lastPolli = req.url;
  res.writeHead(200, { 'content-type': 'image/png', 'content-length': '8' });
  res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
});
/* fal.ai falso, cola para 3D/video/voz/fondo/escalado: crea el job, completa,
   y sirve el artefacto según el modelo pedido. */
let last3dInput = null;
let lastQueueModel = null;
const queueMock = http.createServer((req, res) => {
  const base = 'http://127.0.0.1:' + queueMock.address().port;
  if (req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      lastQueueModel = req.url;
      try { last3dInput = JSON.parse(body).input; } catch { last3dInput = null; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ request_id: 'r1', status_url: base + '/status', response_url: base + '/response' }));
    });
    return;
  }
  if (req.url === '/status') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ status: 'COMPLETED' }));
  }
  if (req.url === '/response') {
    const m = String(lastQueueModel || '');
    let payload;
    if (m.includes('trellis')) payload = { model_mesh: { url: base + '/mesh.glb' } };
    else if (m.includes('kling')) payload = { video: { url: base + '/clip.mp4' } };
    else if (m.includes('elevenlabs')) payload = { audio: { url: base + '/voice.mp3' } };
    else payload = { image: { url: base + '/out.png' } };
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(payload));
  }
  if (req.url === '/mesh.glb') {
    const glb = Buffer.concat([Buffer.from('glTF'), Buffer.alloc(120, 1)]);
    res.writeHead(200, { 'content-type': 'model/gltf-binary', 'content-length': String(glb.length) });
    return res.end(glb);
  }
  if (req.url === '/clip.mp4') {
    const mp4 = Buffer.concat([Buffer.from('\x00\x00\x00\x18ftypmp42'), Buffer.alloc(64, 1)]);
    res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(mp4.length) });
    return res.end(mp4);
  }
  if (req.url === '/voice.mp3') {
    const mp3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(64, 1)]);
    res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': String(mp3.length) });
    return res.end(mp3);
  }
  if (req.url === '/out.png') {
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': '8' });
    return res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  }
  res.writeHead(404); res.end();
});

/* fal.ai falso: devuelve la URL de una imagen que también sirve este mock. */
let lastFal = null;
const falMock = http.createServer((req, res) => {
  if (req.url === '/one.png') {
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': '8' });
    return res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  }
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    let payload = {};
    try { payload = JSON.parse(body); } catch { /* noop */ }
    lastFal = { prompt: payload.prompt || null, auth: req.headers.authorization || null, url: req.url };
    const base = 'http://127.0.0.1:' + falMock.address().port;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ images: [{ url: base + '/one.png', width: 1024, height: 1024 }] }));
  });
});

/* Meshy falso: text-to-3d / image-to-3d → tarea → GLB. */
let lastMeshy = null;
const meshyMock = http.createServer((req, res) => {
  const base = 'http://127.0.0.1:' + meshyMock.address().port;
  if ((req.url === '/openapi/v2/text-to-3d' || req.url === '/openapi/v2/image-to-3d') && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      try { lastMeshy = JSON.parse(body); } catch { /* noop */ }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'meshy-task-1', status: 'PENDING' }));
    });
    return;
  }
  if (req.url === '/openapi/v2/tasks/meshy-task-1') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'meshy-task-1', status: 'SUCCEEDED', output: { model_urls: { glb: base + '/mesh.glb' } } }));
    return;
  }
  if (req.url === '/mesh.glb') {
    const glb = Buffer.concat([Buffer.from('glTF'), Buffer.alloc(120, 1)]);
    res.writeHead(200, { 'content-type': 'model/gltf-binary', 'content-length': String(glb.length) });
    return res.end(glb);
  }
  res.writeHead(404); res.end();
});

function walletFor(i) {
  const pk = '0x' + i.toString(16).padStart(64, '0');
  return { pk, addr: cc.addressFromPrivate(pk) };
}

function makeAuth(wallet, amount, nonce, treasury, ttl = 600) {
  const now = Math.floor(Date.now() / 1000);
  const a = {
    from: wallet.addr, to: treasury, value: String(amount),
    validAfter: String(now - 60), validBefore: String(now + ttl), nonce: nonce || ('0x' + crypto.randomBytes(32).toString('hex')),
  };
  const digest = chain.twaDigest({
    from: a.from, to: a.to, value: BigInt(a.value),
    validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce,
  });
  const sig = cc.signDigest(digest, wallet.pk);
  return {
    authorization: a,
    signature: { v: 27 + sig.yParity, r: '0x' + sig.r.toString(16).padStart(64, '0'), s: '0x' + sig.s.toString(16).padStart(64, '0') },
  };
}

function makeStake(wallet, amount, ttl = 3600) {
  const deadline = Math.floor(Date.now() / 1000) + ttl;
  const digest = staking.stakeDigest({ wallet: wallet.addr, amount: BigInt(amount), deadline });
  const sig = cc.signDigest(digest, wallet.pk);
  return {
    wallet: wallet.addr,
    amount: String(amount),
    deadline,
    signature: {
      v: 27 + sig.yParity,
      r: '0x' + sig.r.toString(16).padStart(64, '0'),
      s: '0x' + sig.s.toString(16).padStart(64, '0'),
    },
  };
}

async function main() {
  const rpcPort = await listen(rpcMock);
  const providerPort = await listen(providerMock);
  const meshyPort = await listen(meshyMock);

  const probe = http.createServer(() => {});
  const port = await listen(probe);
  await new Promise((r) => probe.close(r));

  const relayerKey = '0x' + crypto.randomBytes(32).toString('hex');
  const child = spawn(process.execPath, [path.join(ROOT, 'server/server.js')], {
    env: {
      ...process.env,
      DONE_PORT: String(port),
      DONE_TREASURY: TREASURY,
      DONE_DAILY_CAP_USDG: '1.0',
      DONE_DATA_DIR: path.join(TMP, 'data'),
      DONE_ADMIN_TOKEN: 'test-secret',
      DONE_RPC_URL: 'http://127.0.0.1:' + rpcPort,
      DONE_PROVIDER_WEBHOOK: 'http://127.0.0.1:' + providerPort + '/job',
      DONE_IMAGE_PROVIDER: 'off',
      DONE_CREDITS_ENABLED: '1',
      DONE_TOKEN_CA: TOKEN_CA,
      RELAYER_PRIVATE_KEY: relayerKey,
      NODE_ENV: 'test',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });

  const B = 'http://127.0.0.1:' + port;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let ready = false;
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(B + '/api/health');
      if (r.ok) { ready = true; break; }
    } catch { /* esperando */ }
    await sleep(100);
  }
  if (!ready) {
    console.log('\n[3] el servidor no arrancó\n' + logs);
    process.exit(1);
  }

  const get = (p) => fetch(B + p).then(async (r) => ({ status: r.status, body: await r.text() }));
  const post = (p, obj, headers) => fetch(B + p, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(headers || {}) },
    body: typeof obj === 'string' ? obj : JSON.stringify(obj),
  }).then(async (r) => ({ status: r.status, body: await r.text() }));
  const jsonOf = (r) => { try { return JSON.parse(r.body); } catch { return null; } };
  const quote = (item, wallet, extra) => {
    const body = { wallet };
    if (typeof extra === 'string') body.prompt = extra;
    else if (extra && typeof extra === 'object') Object.assign(body, extra);
    return post('/api/jobs/' + item + '/quote', body);
  };
  const pay = (jobId, payload, headers) => post('/api/jobs/' + jobId + '/pay', payload, headers);

  console.log('\n[3] servidor y sitio');
  {
    const h = await get('/api/health');
    const b = jsonOf(h);
    check('health 200', h.status === 200);
    check('treasury configurada', b && b.treasury === TREASURY);
    check('modo settle (relayer presente)', b && b.mode === 'settle');
    check('tope 1.0 USDG', b && b.daily_cap_usdg === 1.0);

    const root = await get('/');
    check('GET / sirve la landing', root.status === 200 && root.body.includes('DONE'));
    const docs = await get('/docs.html');
    check('GET /docs.html sirve las docs', docs.status === 200 && docs.body.includes('API reference'));
    const wp = await get('/whitepaper.html');
    check('GET /whitepaper.html sirve el paper', wp.status === 200 && wp.body.includes('Whitepaper'));
    const logo = await get('/assets/mark.svg');
    check('GET /assets/mark.svg sirve el logo', logo.status === 200);
    const og = await get('/assets/logo.jpg');
    check('GET /assets/logo.jpg sirve la imagen social', og.status === 200);
    const trav = await get('/%2e%2e/server/server.js');
    check('path traversal bloqueado', trav.status === 403 || trav.status === 404);
    const index = await get('/index.html');
    check('GET /index.html sirve la landing', index.status === 200);
  }

  console.log('\n[4] catálogo y cotización');
  const w1 = walletFor(1);
  {
    const c = jsonOf(await get('/api/jobs'));
    check('catálogo con 7 trabajos', c && c.jobs.length === 7);
    check('precio de image = 0.01', c && c.jobs.find((j) => j.id === 'image').price_usdg === 0.01);

    const bad = await quote('image', '0x123');
    check('wallet inválida → 400', bad.status === 400);
    const unknown = await quote('nope', w1.addr);
    check('trabajo inexistente → 404', unknown.status === 404);

    const q = await quote('image', w1.addr, 'a lime check on black');
    const qb = jsonOf(q);
    check('cotización → 402', q.status === 402);
    check('payload trae job_id', qb && /^job_[0-9a-f]{16}$/.test(qb.job_id));
    check('accepts[0] con amount 10000', qb && qb.accepts[0].amount === '10000');
    check('accepts[0] apunta a la treasury', qb && qb.accepts[0].payTo === TREASURY);
    check('accepts[0] con maxAmountRequired (forma x402)', qb && qb.accepts[0].maxAmountRequired === '10000');

    const noPrompt = await quote('image', w1.addr);
    check('image sin prompt → 400 prompt_required', noPrompt.status === 400 && jsonOf(noPrompt).error === 'prompt_required', jsonOf(noPrompt));
    const longPrompt = await quote('image', w1.addr, 'x'.repeat(1001));
    check('prompt de 1001 → 400 prompt_too_long', longPrompt.status === 400 && jsonOf(longPrompt).error === 'prompt_too_long', jsonOf(longPrompt));
    const maxPrompt = await quote('image', w1.addr, 'x'.repeat(1000));
    check('prompt de 1000 → 402', maxPrompt.status === 402);
    const voiceNo = await quote('voice', w1.addr);
    check('voice sin prompt → 400 prompt_required', voiceNo.status === 400 && jsonOf(voiceNo).error === 'prompt_required');
    const rmNoImg = await quote('remove-bg', w1.addr);
    check('remove-bg sin imagen → 400 image_required', rmNoImg.status === 400 && jsonOf(rmNoImg).error === 'image_required', jsonOf(rmNoImg));
    const noPromptJob = await quote('remove-bg', w1.addr, { image: 'https://example.com/in.png' });
    check('remove-bg con imagen → 402 (no requiere prompt)', noPromptJob.status === 402);
    const jobsList = jsonOf(await get('/api/jobs'));
    check('el catálogo marca requires_prompt', jobsList && jobsList.jobs.find((j) => j.id === 'image').requires_prompt === true && jobsList.jobs.find((j) => j.id === 'remove-bg').requires_prompt === false);
  }

  console.log('\n[5] pago por firma y entrega');
  let deliveredJobId = null;
  {
    const q = jsonOf(await quote('image', w1.addr, 'a lime check'));
    const auth = makeAuth(w1, 10000, null, TREASURY);
    const r = await pay(q.job_id, { method: 'signature', ...auth });
    const body = jsonOf(r);
    check('pago con firma → 200', r.status === 200, body);
    check('estado delivered', body && body.status === 'delivered');
    check('el pago devuelve el output', body && typeof body.output === 'string' && /cdn\.example/.test(body.output), body && body.output);
    check('el prompt llegó al proveedor', lastProviderPrompt === 'a lime check', lastProviderPrompt);
    check('recibo con hash', body && /^0x[0-9a-f]{64}$/.test(body.receipt.hash));
    check('ancla on-chain presente', body && /^0x[0-9a-f]{64}$/.test(body.receipt.anchor_tx));
    check('pay_tx presente', body && /^0x[0-9a-f]{64}$/.test(body.receipt.pay_tx));
    deliveredJobId = q.job_id;

    const j = jsonOf(await get('/api/jobs/' + q.job_id));
    check('el trabajo reporta delivered', j && j.status === 'delivered');
    check('el output se devuelve', typeof j.output === 'string' && /cdn\.example/.test(j.output), j && j.output);

    const rc = jsonOf(await get('/api/receipt/' + q.job_id));
    check('recibo público 200', rc && rc.status === 'delivered');
    check('recibo con anchor', rc && rc.anchor === 'anchored');
    check('el recibo incluye output', rc && typeof rc.output === 'string' && /cdn\.example/.test(rc.output), rc && rc.output);
  }

  console.log('\n[5b] entrega real con fal.ai');
  let falChild = null;
  {
    const falPort = await listen(falMock);
    const probe2 = http.createServer(() => {});
    const falAppPort = await listen(probe2);
    await new Promise((r) => probe2.close(r));

    falChild = spawn(process.execPath, [path.join(ROOT, 'server/server.js')], {
      env: {
        ...process.env,
        DONE_PORT: String(falAppPort),
        DONE_TREASURY: TREASURY,
        DONE_DAILY_CAP_USDG: '5',
        DONE_DATA_DIR: path.join(TMP, 'data-fal'),
        DONE_RPC_URL: 'http://127.0.0.1:' + rpcPort,
        RELAYER_PRIVATE_KEY: relayerKey,
        FAL_KEY: 'test-fal-key',
        FAL_BASE_URL: 'http://127.0.0.1:' + falPort,
        DONE_PUBLIC_URL: 'http://127.0.0.1:' + falAppPort,
        NODE_ENV: 'test',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const B2 = 'http://127.0.0.1:' + falAppPort;
    let falReady = false;
    for (let i = 0; i < 80; i++) {
      try { const r = await fetch(B2 + '/api/health'); if (r.ok) { falReady = true; break; } } catch { /* esperando */ }
      await sleep(100);
    }
    check('servidor con FAL_KEY arranca', falReady);

    if (falReady) {
      const h2 = await (await fetch(B2 + '/api/health')).json();
      check('health reporta imagen activa', h2 && h2.providers && h2.providers.image === true, h2 && h2.providers);

      const w7 = walletFor(7);
      const qr = await fetch(B2 + '/api/jobs/image/quote', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ wallet: w7.addr, prompt: 'a green check on black' }),
      });
      const qj = await qr.json();
      check('quote con fal → 402', qr.status === 402);

      const auth = makeAuth(w7, 10000, null, TREASURY);
      const pr = await fetch(B2 + '/api/jobs/' + qj.job_id + '/pay', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method: 'signature', ...auth }),
      });
      const pj = await pr.json();
      check('fal entrega → delivered con artefacto', pr.status === 200 && pj.status === 'delivered' && /^http:\/\/127\.0\.0\.1:\d+\/f\/job_[0-9a-f]{16}\.png$/.test(pj.output || ''), pj);
      const art = pj.output ? await fetch(pj.output) : null;
      check('el artefacto se sirve como imagen', Boolean(art) && art.status === 200 && String(art.headers.get('content-type') || '').startsWith('image/'));
      check('fal recibió el prompt', Boolean(lastFal) && lastFal.prompt === 'a green check on black', lastFal);
      check('fal recibió la clave por header', Boolean(lastFal) && lastFal.auth === 'Key test-fal-key');
      check('fal llamado al modelo flux schnell', Boolean(lastFal) && /fal-ai\/flux\/schnell/.test(lastFal.url), lastFal && lastFal.url);

      const rc2 = await (await fetch(B2 + '/api/receipt/' + qj.job_id)).json();
      check('el recibo trae el mismo artefacto', rc2.output === pj.output, rc2.output);

      const wpro = walletFor(18);
      const qpr = await fetch(B2 + '/api/jobs/image-pro/quote', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ wallet: wpro.addr, prompt: 'a pro hero shot' }),
      });
      const qprj = await qpr.json();
      check('image-pro con fal → 402 (0.18)', qpr.status === 402 && qprj.accepts[0].amount === '180000', qpr.status);
      const ppr = await fetch(B2 + '/api/jobs/' + qprj.job_id + '/pay', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method: 'signature', ...makeAuth(wpro, 180000, null, TREASURY) }),
      });
      const pprj = await ppr.json();
      check('image-pro entrega con fal', ppr.status === 200 && pprj.status === 'delivered' && /\.png$/.test(pprj.output || ''), pprj);
      check('fal llamado al modelo pro', Boolean(lastFal) && /fal-ai\/flux-pro/.test(lastFal.url || ''), lastFal && lastFal.url);
    }
  }

  console.log('\n[5c] entrega real sin clave (pollinations)');
  let pollChild = null;
  {
    const pollPort = await listen(pollMock);
    const probe3 = http.createServer(() => {});
    const pollAppPort = await listen(probe3);
    await new Promise((r) => probe3.close(r));

    pollChild = spawn(process.execPath, [path.join(ROOT, 'server/server.js')], {
      env: {
        ...process.env,
        DONE_PORT: String(pollAppPort),
        DONE_TREASURY: TREASURY,
        DONE_DAILY_CAP_USDG: '5',
        DONE_DATA_DIR: path.join(TMP, 'data-polli'),
        DONE_RPC_URL: 'http://127.0.0.1:' + rpcPort,
        RELAYER_PRIVATE_KEY: relayerKey,
        DONE_IMAGE_PROVIDER: 'pollinations',
        POLLINATIONS_BASE: 'http://127.0.0.1:' + pollPort + '/prompt',
        DONE_PUBLIC_URL: 'http://127.0.0.1:' + pollAppPort,
        NODE_ENV: 'test',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const B3 = 'http://127.0.0.1:' + pollAppPort;
    let pollReady = false;
    for (let i = 0; i < 80; i++) {
      try { const r = await fetch(B3 + '/api/health'); if (r.ok) { pollReady = true; break; } } catch { /* esperando */ }
      await sleep(100);
    }
    check('servidor sin FAL_KEY arranca', pollReady);

    if (pollReady) {
      const h3 = await (await fetch(B3 + '/api/health')).json();
      check('health reporta imagen activa (2)', h3.providers.image === true, h3.providers);

      const w8 = walletFor(8);
      const qr = await fetch(B3 + '/api/jobs/image/quote', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ wallet: w8.addr, prompt: 'a green check on black' }),
      });
      const qj = await qr.json();
      const auth = makeAuth(w8, 10000, null, TREASURY);
      const pr = await fetch(B3 + '/api/jobs/' + qj.job_id + '/pay', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method: 'signature', ...auth }),
      });
      const pj = await pr.json();
      check('entrega sin clave → delivered', pr.status === 200 && pj.status === 'delivered', pj);
      check('la URL entregada es nuestra', typeof pj.output === 'string' && pj.output.startsWith('http://127.0.0.1:' + pollAppPort + '/f/'), pj.output);
      check('la URL no filtra el prompt', typeof pj.output === 'string' && pj.output.indexOf('green') === -1 && pj.output.indexOf('prompt') === -1, pj.output);
      const art2 = pj.output ? await fetch(pj.output) : null;
      check('el artefacto de pollinations se sirve', Boolean(art2) && art2.status === 200 && String(art2.headers.get('content-type') || '').startsWith('image/'));
      check('el prompt llegó al proveedor', Boolean(lastPolli) && /a green check on black/.test(decodeURIComponent(lastPolli)), lastPolli && decodeURIComponent(lastPolli).slice(0, 80));

      const vNo = await fetch(B3 + '/api/jobs/video-5s/quote', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ wallet: w8.addr, prompt: 'x' }),
      });
      check('video sin proveedor (sin FAL_KEY) → 503', vNo.status === 503, vNo.status);
    }
  }

  console.log('\n[5d] model-3d con TRELLIS (mock de cola)');
  let threeChild = null;
  {
    const qPort = await listen(queueMock);
    const probe4 = http.createServer(() => {});
    const threePort = await listen(probe4);
    await new Promise((r) => probe4.close(r));

    threeChild = spawn(process.execPath, [path.join(ROOT, 'server/server.js')], {
      env: {
        ...process.env,
        DONE_PORT: String(threePort),
        DONE_TREASURY: TREASURY,
        DONE_DAILY_CAP_USDG: '5',
        DONE_DATA_DIR: path.join(TMP, 'data-3d'),
        DONE_RPC_URL: 'http://127.0.0.1:' + rpcPort,
        RELAYER_PRIVATE_KEY: relayerKey,
        DONE_IMAGE_PROVIDER: 'off',
        FAL_KEY: 'test-fal-key',
        FAL_QUEUE_URL: 'http://127.0.0.1:' + qPort,
        DONE_MESHY_KEY: 'test-meshy-key',
        DONE_MESHY_BASE: 'http://127.0.0.1:' + meshyPort,
        DONE_PUBLIC_URL: 'http://127.0.0.1:' + threePort,
        DONE_TOKEN_CA: TOKEN_CA,
        NODE_ENV: 'test',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    threeChild.stderr.on('data', (d) => process.stderr.write('[3d] ' + d));
    threeChild.stdout.on('data', (d) => process.stderr.write('[3d-out] ' + d));

    const B4 = 'http://127.0.0.1:' + threePort;
    let ready4 = false;
    for (let i = 0; i < 80; i++) {
      try { const r = await fetch(B4 + '/api/health'); if (r.ok) { ready4 = true; break; } } catch { /* esperando */ }
      await sleep(100);
    }
    check('servidor 3D arranca', ready4);

    if (ready4) {
      const h4 = await (await fetch(B4 + '/api/health')).json();
      check('health reporta 3D activo', h4.provider_3d === 'on', h4.provider_3d);

      const w9 = walletFor(20);
      const sinPrompt = await fetch(B4 + '/api/jobs/model-3d/quote', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ wallet: w9.addr }),
      });
      check('model-3d sin prompt → 400', sinPrompt.status === 400, sinPrompt.status);

      const qr4 = await fetch(B4 + '/api/jobs/model-3d/quote', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ wallet: w9.addr, prompt: 'a small cat' }),
      });
      const q4 = await qr4.json();
      check('model-3d con prompt → 402', qr4.status === 402 && q4.accepts[0].amount === '750000', qr4.status);

      const pay4 = await fetch(B4 + '/api/jobs/' + q4.job_id + '/pay', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method: 'signature', ...makeAuth(w9, 750000, null, TREASURY) }),
      });
      const p4 = await pay4.json();
      check('model-3d entrega el GLB', pay4.status === 200 && p4.status === 'delivered', p4);
      check('la URL entregada es .glb', /\.glb$/.test(p4.output || ''), p4.output);
      check('el proveedor 3D recibió el prompt', Boolean(lastMeshy && /small cat/.test(lastMeshy.prompt || '')), lastMeshy);

      const glb = p4.output ? await fetch(p4.output) : null;
      const buf = glb ? Buffer.from(await glb.arrayBuffer()) : Buffer.alloc(0);
      check('el GLB se sirve con su firma', Boolean(glb) && glb.status === 200 && buf.slice(0, 4).toString() === 'glTF', buf.slice(0, 4).toString());

      /* video y remove-bg por la misma cola de fal */
      const qv = await fetch(B4 + '/api/jobs/video-5s/quote', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ wallet: w9.addr, prompt: 'a rotating coin' }),
      });
      const qvj = await qv.json();
      check('video-5s con FAL_KEY → 402', qv.status === 402, qv.status);
      const pv = await fetch(B4 + '/api/jobs/' + qvj.job_id + '/pay', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method: 'signature', ...makeAuth(w9, 750000, null, TREASURY) }),
      });
      const pvj = await pv.json();
      check('video-5s entrega el clip', pv.status === 200 && pvj.status === 'delivered', pvj);
      check('la URL entregada es .mp4', /\.mp4$/.test(pvj.output || ''), pvj.output);
      check('el proveedor recibió el prompt de video', /rotating coin/.test(String((last3dInput && last3dInput.prompt) || '')), last3dInput);
      const clip = pvj.output ? await fetch(pvj.output) : null;
      check('el clip se sirve como video', Boolean(clip) && clip.status === 200 && String(clip.headers.get('content-type') || '').startsWith('video/'), clip && clip.status);

      const qrm = await fetch(B4 + '/api/jobs/remove-bg/quote', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ wallet: w9.addr, image: 'https://example.com/in.png' }),
      });
      const qrmj = await qrm.json();
      check('remove-bg con FAL_KEY → 402', qrm.status === 402, qrm.status);
      const prm = await fetch(B4 + '/api/jobs/' + qrmj.job_id + '/pay', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method: 'signature', ...makeAuth(w9, 30000, null, TREASURY) }),
      });
      const prmj = await prm.json();
      check('remove-bg entrega el PNG', prm.status === 200 && prmj.status === 'delivered' && /\.png$/.test(prmj.output || ''), prmj);
      check('el proveedor recibió la imagen de fondo', /in\.png/.test(String((last3dInput && last3dInput.image_url) || '')), last3dInput);
      const outimg = prmj.output ? await fetch(prmj.output) : null;
      check('el png de remove-bg se sirve', Boolean(outimg) && outimg.status === 200 && String(outimg.headers.get('content-type') || '').startsWith('image/'), outimg && outimg.status);
    }
  }

  console.log('\n[6] un pago, un trabajo');
  {
    const q = jsonOf(await quote('image', w1.addr, 'nonce reuse test'));
    const auth = makeAuth(w1, 10000, null, TREASURY);
    const first = await pay(q.job_id, { method: 'signature', ...auth });
    check('primer pago ok', first.status === 200);

    const q2 = jsonOf(await quote('image', w1.addr, 'nonce reuse test 2'));
    const second = await pay(q2.job_id, { method: 'signature', ...auth });
    check('reuso del mismo nonce → 409', second.status === 409, jsonOf(second));
  }

  console.log('\n[6b] carrera con autorizaciones distintas');
  {
    const w10 = walletFor(10);
    const q = jsonOf(await quote('image', w10.addr, 'race different nonces'));
    const a1 = makeAuth(w10, 10000, null, TREASURY);
    const a2 = makeAuth(w10, 10000, null, TREASURY);
    const [r1, r2] = await Promise.all([
      pay(q.job_id, { method: 'signature', ...a1 }),
      pay(q.job_id, { method: 'signature', ...a2 }),
    ]);
    const codes = [r1.status, r2.status].sort();
    check('dos pagos simultaneos: uno cobra y el otro 409', codes[0] === 200 && codes[1] === 409, codes);
    const j = jsonOf(await get('/api/jobs/' + q.job_id));
    check('el trabajo se cobra una sola vez', j && j.status === 'delivered', j && j.status);
  }

  console.log('\n[7] carrera de doble cobro');
  {
    const w2 = walletFor(2);
    const qa = jsonOf(await quote('image', w2.addr, 'race test a'));
    const qb = jsonOf(await quote('image', w2.addr, 'race test b'));
    const shared = makeAuth(w2, 10000, null, TREASURY);
    const [ra, rb] = await Promise.all([
      pay(qa.job_id, { method: 'signature', ...shared }),
      pay(qb.job_id, { method: 'signature', ...shared }),
    ]);
    const codes = [ra.status, rb.status].sort();
    check('exactamente un pago y un rechazo', codes[0] === 200 && codes[1] === 409, codes);
  }

  console.log('\n[8] tope diario al liquidar');
  {
    const w5 = walletFor(5); // tope 1.0 USDG
    const qa = await quote('video-5s', w5.addr, 'cap test a');
    const qb = await quote('video-5s', w5.addr, 'cap test b');
    check('dos cotizaciones de 0.75 pasan (aún sin cobrar)', qa.status === 402 && qb.status === 402);
    const ba = jsonOf(qa);
    const bb = jsonOf(qb);
    const pa = await pay(ba.job_id, { method: 'signature', ...makeAuth(w5, 750000, null, TREASURY) });
    check('primer trabajo de 0.75 se cobra', pa.status === 200, jsonOf(pa));
    const pb = await pay(bb.job_id, { method: 'signature', ...makeAuth(w5, 750000, null, TREASURY) });
    check('el segundo se bloquea por tope → 429', pb.status === 429, jsonOf(pb));
  }

  console.log('\n[9] reembolso');
  let refundJobId = null;
  {
    const q = jsonOf(await quote('upscale', w1.addr, { image: 'https://example.com/in.png', prompt: 'FAIL please' }));
    const r = await pay(q.job_id, { method: 'signature', ...makeAuth(w1, 10000, null, TREASURY) });
    const body = jsonOf(r);
    // upscale cuesta 10000 micro; la firma va por 10000
    check('proveedor que falla → 200 con estado refund_pending', r.status === 200 && body.status === 'refund_pending', body);
    refundJobId = q.job_id;

    const ada = await post('/api/admin/refund', { job_id: refundJobId, txHash: '0x' + 'ab'.repeat(32) });
    check('admin sin token → 404', ada.status === 404);

    const adb = await post('/api/admin/refund', { job_id: refundJobId, txHash: '0x' + 'ab'.repeat(32) }, { 'x-done-admin': 'wrong' });
    check('admin con token incorrecto → 404', adb.status === 404);

    const adc = await post('/api/admin/refund', { job_id: refundJobId, txHash: '0x' + 'ab'.repeat(32) }, { 'x-done-admin': 'test-secret' });
    const rb = jsonOf(adc);
    check('reembolso verificado → 200', adc.status === 200, rb);
    check('estado refunded', rb && rb.status === 'refunded');
    check('recibo de reembolso con hash', Boolean(rb && rb.refund && /^0x[0-9a-f]{64}$/.test(rb.refund.hash)), rb && rb.refund);

    const rc = jsonOf(await get('/api/receipt/' + refundJobId));
    check('el recibo público muestra el reembolso', rc && rc.refund && rc.refund.tx === '0x' + 'ab'.repeat(32));

    const again = await post('/api/admin/refund', { job_id: refundJobId, txHash: '0x' + 'cd'.repeat(32) }, { 'x-done-admin': 'test-secret' });
    check('no se reembolsa dos veces → 409', again.status === 409, jsonOf(again));

    const del = await post('/api/admin/deliver', { job_id: refundJobId, output: {} }, { 'x-done-admin': 'test-secret' });
    check('un reembolsado no se marca entregado → 409', del.status === 409);
  }

  console.log('\n[10] validación de entradas');
  {
    const raw = await post('/api/jobs/image/quote', 'no-json');
    check('JSON inválido → 400', raw.status === 400, raw.body.slice(0, 80));

    const big = JSON.stringify({ wallet: w1.addr, prompt: 'x'.repeat(40000) });
    const tooBig = await post('/api/jobs/image/quote', big);
    check('cuerpo > 32 KB → 413', tooBig.status === 413, tooBig.status);

    const q = jsonOf(await quote('image', w1.addr, 'validation a'));
    const auth = makeAuth(w1, 10000, null, TREASURY);
    delete auth.authorization.validAfter;
    const missing = await pay(q.job_id, { method: 'signature', ...auth });
    check('authorization sin validAfter → 400', missing.status === 400, jsonOf(missing));

    const q2 = jsonOf(await quote('image', w1.addr, 'validation b'));
    const auth2 = makeAuth(w1, 10000, null, TREASURY);
    auth2.authorization.to = '0x' + 'e'.repeat(40);
    const wrongTo = await pay(q2.job_id, { method: 'signature', ...auth2 });
    check('authorization a otra dirección → 400', wrongTo.status === 400);

    const q3 = jsonOf(await quote('image', w1.addr, 'validation c'));
    const auth3 = makeAuth(w1, 9999, null, TREASURY);
    const wrongAmount = await pay(q3.job_id, { method: 'signature', ...auth3 });
    check('monto distinto al cotizado → 400', wrongAmount.status === 400);

    const q4 = jsonOf(await quote('image', w1.addr, 'validation d'));
    const auth4 = makeAuth(w1, 10000, null, TREASURY);
    const other = walletFor(9);
    auth4.authorization.from = other.addr;
    const wrongFrom = await pay(q4.job_id, { method: 'signature', ...auth4 });
    check('from distinto de la wallet cotizada → 400', wrongFrom.status === 400);

    const noMethod = await post('/api/jobs/' + q.job_id + '/pay', {});
    check('sin método de pago → 400', noMethod.status === 400);

    const notFound = await get('/api/nope');
    check('API desconocida → 404', notFound.status === 404);
  }

  console.log('\n[12] work credits (fase 2)');
  {
    const wC = walletFor(11);
    const wD = walletFor(12);
    const wF = walletFor(16);
    const st = await post('/api/staking/stake', makeStake(wC, '1000000000000000000000'));
    check('stake firmado (EIP-712) aceptado', st.status === 200, jsonOf(st));
    const badSig = await post('/api/staking/stake', { ...makeStake(wC, '1000'), wallet: wD.addr });
    check('attestation de otra wallet → 401', badSig.status === 401 && jsonOf(badSig).error === 'signer_mismatch', jsonOf(badSig));
    const tooMuch = await post('/api/staking/stake', makeStake(wC, '999999999999999999999999999'));
    check('stake mayor al saldo del token → 402', tooMuch.status === 402 && jsonOf(tooMuch).error === 'insufficient_token_balance', jsonOf(tooMuch));
    const noSig = await post('/api/staking/stake', { wallet: wC.addr, amount: '1000' });
    check('stake sin firma → 401', noSig.status === 401, jsonOf(noSig));

    /* ingreso real en USDG dentro de la época (varias wallets por el tope) */
    for (let i = 13; i <= 15; i++) {
      const w = walletFor(i);
      const q = jsonOf(await quote('remove-bg', w.addr, { image: 'https://example.com/in.png' }));
      const r = await pay(q.job_id, { method: 'signature', ...makeAuth(w, 30000, null, TREASURY) });
      check('ingreso ' + i + ' cobrado', r.status === 200, jsonOf(r));
    }

    /* unstake: cooldown de 7 días y sin peso durante el cooldown */
    await post('/api/staking/stake', makeStake(wD, '1000000000000000000000'));
    await post('/api/staking/stake', makeStake(wF, '1000000000000000000000'));
    tokenBalances[wF.addr.toLowerCase()] = 1n; /* movió los tokens: el peso debe caer */
    const un = await post('/api/staking/unstake', { wallet: wD.addr });
    const unj = jsonOf(un);
    check('unstake abre cooldown de 7 días', un.status === 200 && unj.cooldown_until >= Math.floor(Date.now() / 1000) + 6 * 24 * 3600, unj);

    const close = await post('/api/admin/credits/close-epoch', { force: true }, { 'x-done-admin': 'test-secret' });
    const ep = jsonOf(close).epoch;
    check('la época cierra con recibo de fondeo', close.status === 200 && ep && /^0x[0-9a-f]{64}$/.test(ep.funding_hash), ep && ep.funding_hash);
    check('créditos emitidos = 25% exacto de los ingresos netos',
      ep && BigInt(ep.minted_micro) === (BigInt(ep.revenue_micro) * 2500n) / 10000n,
      ep && { revenue: ep.revenue_micro, minted: ep.minted_micro });
    check('en cooldown no acumula peso', ep && (ep.shares[wD.addr] === undefined || BigInt(ep.shares[wD.addr]) === 0n), ep && ep.shares[wD.addr]);
    check('sin saldo al cierre no recibe crédito', ep && (ep.shares[wF.addr] === undefined || BigInt(ep.shares[wF.addr]) === 0n), ep && ep.shares[wF.addr]);

    const cl = await post('/api/credits/claim', { wallet: wC.addr, epoch: ep.id });
    const clj = jsonOf(cl);
    check('claim acredita el saldo', cl.status === 200 && BigInt(clj.credited) > 0n, clj);

    const qc = jsonOf(await quote('image', wC.addr, 'paid with work credit'));
    const payC = await pay(qc.job_id, { method: 'credit' });
    const bc = jsonOf(payC);
    check('trabajo pagado 100% con crédito → 200', payC.status === 200, bc);
    check('el recibo lleva payment_method credit', bc && bc.payment_method === 'credit');
    check('el recibo sigue anclado', bc && bc.receipt && /^0x[0-9a-f]{64}$/.test(bc.receipt.hash));
    const rc = jsonOf(await get('/api/receipt/' + qc.job_id));
    check('el recibo público dice credit', rc && rc.payment_method === 'credit');

    /* 4) pagado con crédito y sin entrega real: nunca delivered */
    const qf = jsonOf(await quote('image', wC.addr, 'FAIL credit delivery'));
    const pf = await pay(qf.job_id, { method: 'credit' });
    const bf = jsonOf(pf);
    check('si la entrega falla no se marca delivered', pf.status === 200 && bf.status === 'refund_pending', bf);
    check('y no hay output', bf && bf.output === null);
  }

  console.log('\n[13] feed público y recibo siempre disponible');
  {
    const feed = jsonOf(await get('/api/feed'));
    check('el feed devuelve pagos', Array.isArray(feed.feed) && feed.feed.length > 0, feed.count);
    const raw = JSON.stringify(feed);
    check('el feed no filtra el prompt', !raw.includes('FAIL credit delivery') && !raw.includes('a green check') && !raw.includes('"prompt"'));
    const first = feed.feed[0];
    check('cada entrada trae su recibo', /^0x[0-9a-f]{64}$/.test(first.receipt_hash || ''), first.receipt_hash);
    const rc = await get('/api/receipt/' + first.job_id);
    check('el recibo responde 200 para un trabajo pagado', rc.status === 200 && /^0x/.test(jsonOf(rc).receipt_hash || ''), rc.status);
    const unknown = await get('/api/receipt/job_0000000000000000');
    check('sin pago sigue siendo 404', unknown.status === 404, unknown.status);
  }

  console.log('\n[11] el servidor no se cae');
  {
    const h = await get('/api/health');
    check('health sigue 200', h.status === 200);
    check('el RPC falso recibió liquidaciones', rpcCalls.includes('eth_sendRawTransaction'));
    check('el proceso sigue vivo', child.exitCode === null);
  }

  child.kill('SIGTERM');
  await new Promise((r) => child.on('exit', r));
  if (falChild) {
    falChild.kill('SIGTERM');
    await new Promise((r) => falChild.on('exit', r));
  }
  if (threeChild) {
    threeChild.kill('SIGTERM');
    await new Promise((r) => threeChild.on('exit', r));
  }
  await new Promise((r) => queueMock.close(r));
  if (pollChild) {
    pollChild.kill('SIGTERM');
    await new Promise((r) => pollChild.on('exit', r));
  }
  await new Promise((r) => rpcMock.close(r));
  await new Promise((r) => providerMock.close(r));
  await new Promise((r) => falMock.close(r));
  await new Promise((r) => pollMock.close(r));

  console.log('\n────────────────────────────────────────');
  console.log('  ' + pass + ' pasaron · ' + fail + ' fallaron');
  if (fail) {
    console.log('  fallas: ' + failures.join(' | '));
    console.log('\n--- log del servidor ---\n' + logs.slice(-4000));
  }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* noop */ }
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error('ERROR FATAL', e);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* noop */ }
  process.exit(1);
});










