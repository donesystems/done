'use strict';
/* DONE · Step 2 — crypto base sin dependencias.
   Curva secp256k1 con BigInt (mismo enfoque que pons-memory/verify.js de BRAIN):
   ecrecover desde un digest EIP-712, firma ECDSA para las tx del relayer y RLP
   para construir transacciones EIP-1559. Nada de esto toca claves del usuario:
   la única clave que firma aquí es la del relayer, leída de env en server.js. */

const crypto = require('crypto');
const { keccak256 } = require('./keccak');

const P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2Fn;
const N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;
const GX = 0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798n;
const GY = 0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8n;
const G = { x: GX, y: GY };

const mod = (a, m) => { const r = a % m; return r < 0n ? r + m : r; };

function inv(a, m) {
  let [old_r, r] = [mod(a, m), m];
  let [old_s, s] = [1n, 0n];
  while (r !== 0n) {
    const q = old_r / r;
    [old_r, r] = [r, old_r - q * r];
    [old_s, s] = [s, old_s - q * s];
  }
  if (old_r !== 1n) throw new Error('no invertible');
  return mod(old_s, m);
}

function powMod(b, e, m) {
  let r = 1n; b = mod(b, m);
  while (e > 0n) { if (e & 1n) r = (r * b) % m; b = (b * b) % m; e >>= 1n; }
  return r;
}

function add(p1, p2) {
  if (!p1) return p2;
  if (!p2) return p1;
  if (p1.x === p2.x) {
    if (mod(p1.y + p2.y, P) === 0n) return null;
    const l = mod((3n * p1.x * p1.x) * inv(2n * p1.y, P), P);
    const x = mod(l * l - 2n * p1.x, P);
    return { x, y: mod(l * (p1.x - x) - p1.y, P) };
  }
  const l = mod((p2.y - p1.y) * inv(p2.x - p1.x, P), P);
  const x = mod(l * l - p1.x - p2.x, P);
  return { x, y: mod(l * (p1.x - x) - p1.y, P) };
}

function mul(k, pt = G) {
  let r = null, a = pt;
  k = mod(k, N);
  while (k > 0n) { if (k & 1n) r = add(r, a); a = add(a, a); k >>= 1n; }
  return r;
}

const hexToBig = (hex) => BigInt('0x' + (hex.startsWith('0x') ? hex.slice(2) : hex || '0'));
const bigToHex32 = (b) => b.toString(16).padStart(64, '0');

function addressFromPoint(pt) {
  const pub = Buffer.concat([Buffer.from(bigToHex32(pt.x), 'hex'), Buffer.from(bigToHex32(pt.y), 'hex')]);
  return '0x' + keccak256(pub).subarray(12).toString('hex');
}

function addressFromPrivate(privHex) {
  return addressFromPoint(mul(hexToBig(privHex)));
}

/* Recupera la dirección que firmó un digest de 32 bytes (EIP-712 / EIP-3009). */
function recoverFromDigest(digestBuf, v, rHex, sHex) {
  const r = hexToBig(rHex), s = hexToBig(sHex);
  if (r <= 0n || r >= N || s <= 0n || s >= N) throw new Error('firma fuera de rango');
  const recId = v >= 27 ? v - 27 : v;
  if (recId < 0 || recId > 3) throw new Error('v inválido');
  const x = r + BigInt(recId >> 1) * N;
  if (x >= P) throw new Error('x fuera de campo');
  const alpha = mod(x * x * x + 7n, P);
  let y = powMod(alpha, (P + 1n) / 4n, P);
  if ((y & 1n) !== BigInt(recId & 1)) y = P - y;
  const R = { x, y };
  if (mul(N, R) !== null) throw new Error('R no está en la curva');
  const e = hexToBig(digestBuf.toString('hex'));
  const rInv = inv(r, N);
  const Q = mul(rInv, add(mul(s, R), mul(mod(-e, N))));
  if (!Q) throw new Error('recuperación imposible');
  return addressFromPoint(Q);
}

/* Firma ECDSA de un digest con la clave del relayer. k aleatorio + low-s. */
function signDigest(digestBuf, privHex) {
  const d = hexToBig(privHex);
  const e = hexToBig(digestBuf.toString('hex'));
  for (;;) {
    const k = mod(hexToBig(crypto.randomBytes(32).toString('hex')), N - 1n) + 1n;
    const R = mul(k);
    const r = mod(R.x, N);
    if (r === 0n) continue;
    let s = mod(inv(k, N) * (e + r * d), N);
    if (s === 0n) continue;
    let yParity = Number(R.y & 1n);
    if (s > N / 2n) { s = N - s; yParity ^= 1; }
    return { r, s, yParity };
  }
}

/* ---------- RLP ---------- */
function rlpEncode(item) {
  if (Array.isArray(item)) {
    const payload = Buffer.concat(item.map(rlpEncode));
    return Buffer.concat([rlpLength(payload.length, 0xc0), payload]);
  }
  let buf;
  if (typeof item === 'bigint') {
    if (item === 0n) buf = Buffer.alloc(0);
    else { let h = item.toString(16); if (h.length % 2) h = '0' + h; buf = Buffer.from(h, 'hex'); }
  } else if (Buffer.isBuffer(item)) buf = item;
  else if (typeof item === 'number') return rlpEncode(BigInt(item));
  else throw new Error('rlp: tipo no soportado');
  if (buf.length === 1 && buf[0] < 0x80) return buf;
  return Buffer.concat([rlpLength(buf.length, 0x80), buf]);
}
function rlpLength(len, offset) {
  if (len < 56) return Buffer.from([offset + len]);
  let h = len.toString(16); if (h.length % 2) h = '0' + h;
  const lenBuf = Buffer.from(h, 'hex');
  return Buffer.concat([Buffer.from([offset + 55 + lenBuf.length]), lenBuf]);
}

/* ---------- Transacción EIP-1559 firmada ---------- */
function signTx1559({ chainId, nonce, maxPriorityFeePerGas, maxFeePerGas, gasLimit, to, value, data }, privHex) {
  const fields = [
    BigInt(chainId), BigInt(nonce), BigInt(maxPriorityFeePerGas), BigInt(maxFeePerGas),
    BigInt(gasLimit), Buffer.from(to.slice(2), 'hex'), BigInt(value),
    Buffer.from(data.startsWith('0x') ? data.slice(2) : data, 'hex'), [],
  ];
  const payload = Buffer.concat([Buffer.from([0x02]), rlpEncode(fields)]);
  const sighash = keccak256(payload);
  const { r, s, yParity } = signDigest(sighash, privHex);
  const signed = Buffer.concat([Buffer.from([0x02]), rlpEncode([...fields, BigInt(yParity), r, s])]);
  return '0x' + signed.toString('hex');
}

module.exports = { recoverFromDigest, signDigest, signTx1559, addressFromPrivate, hexToBig, bigToHex32, keccak256 };
