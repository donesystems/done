'use strict';
/* keccak-256 (Ethereum, padding 0x01) sin dependencias.
   Node/OpenSSL solo trae SHA3-256, que usa padding 0x06 y da otro hash; para
   selectores de función y topics de eventos hace falta keccak de verdad.
   Lanes de 64 bits con BigInt: lento comparado con C, irrelevante para decenas
   de hashes por consulta. */

const RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n
];

// rho, indexado por x + 5y
const ROTC = [
  0n, 1n, 62n, 28n, 27n,
  36n, 44n, 6n, 55n, 20n,
  3n, 10n, 43n, 25n, 39n,
  41n, 45n, 15n, 21n, 8n,
  18n, 2n, 61n, 56n, 14n
];

const M64 = (1n << 64n) - 1n;

function rotl(x, n) {
  if (n === 0n) return x & M64;
  return ((x << n) | (x >> (64n - n))) & M64;
}

function keccakF(A) {
  const C = new Array(5), B = new Array(25);
  for (let round = 0; round < 24; round++) {
    // theta
    for (let x = 0; x < 5; x++) {
      C[x] = A[x] ^ A[x + 5] ^ A[x + 10] ^ A[x + 15] ^ A[x + 20];
    }
    for (let x = 0; x < 5; x++) {
      const D = C[(x + 4) % 5] ^ rotl(C[(x + 1) % 5], 1n);
      for (let y = 0; y < 5; y++) A[x + 5 * y] ^= D;
    }
    // rho + pi: B[y][(2x+3y) mod 5] = rotl(A[x][y], r[x][y])
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) {
        B[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(A[x + 5 * y], ROTC[x + 5 * y]);
      }
    }
    // chi
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) {
        A[x + 5 * y] = B[x + 5 * y] ^ ((~B[(x + 1) % 5 + 5 * y] & M64) & B[(x + 2) % 5 + 5 * y]);
      }
    }
    // iota
    A[0] ^= RC[round];
  }
  return A;
}

function keccak256(input) {
  const data = typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input);
  const rate = 136; // bytes = 1088 bits
  const padLen = rate - (data.length % rate);
  const buf = Buffer.alloc(data.length + padLen);
  data.copy(buf);
  buf[data.length] ^= 0x01;
  buf[buf.length - 1] ^= 0x80;

  const A = new Array(25).fill(0n);
  for (let off = 0; off < buf.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) {
      A[i] ^= buf.readBigUInt64LE(off + i * 8);
    }
    keccakF(A);
  }

  const out = Buffer.alloc(32);
  for (let i = 0; i < 4; i++) out.writeBigUInt64LE(A[i], i * 8);
  return out;
}

const selector = sig => '0x' + keccak256(sig).subarray(0, 4).toString('hex');
const topic = sig => '0x' + keccak256(sig).toString('hex');

module.exports = { keccak256, selector, topic };
