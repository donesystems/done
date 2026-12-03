'use strict';
/* DONE · cliente JSON-RPC mínimo para Robinhood Chain (4663)
   y helpers del token USDG (Global Dollar, EIP-3009 verificado on-chain:
   authorizationState responde, DOMAIN_SEPARATOR reproducido con name
   "Global Dollar", version "1", chainId 4663, 6 decimales). */

const { keccak256 } = require('./keccak');

const RPC_URL = process.env.DONE_RPC_URL || 'https://rpc.mainnet.chain.robinhood.com';
const CHAIN_ID = 4663;
const USDG = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';
const USDG_DECIMALS = 6;
const RPC_TIMEOUT_MS = Number(process.env.DONE_RPC_TIMEOUT_MS || 20000);

let rpcId = 0;
async function rpc(method, params) {
  const res = await fetch(RPC_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
    signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`RPC ${method}: HTTP ${res.status}`);
  const json = await res.json();
  if (json.error) throw new Error(`RPC ${method}: ${json.error.message || JSON.stringify(json.error)}`);
  return json.result;
}

const ethCall = (to, data) => rpc('eth_call', [{ to, data }, 'latest']);
const getReceipt = (hash) => rpc('eth_getTransactionReceipt', [hash]);
const getTxCount = (addr) => rpc('eth_getTransactionCount', [addr, 'pending']);
const sendRawTx = (raw) => rpc('eth_sendRawTransaction', [raw]);

async function gasFees() {
  const block = await rpc('eth_getBlockByNumber', ['latest', false]);
  const base = BigInt(block.baseFeePerGas || '0x0');
  const gwei = Number(process.env.DONE_PRIORITY_FEE_GWEI || 1);
  const priority = BigInt(Math.round(gwei * 1e9));
  return { maxPriorityFeePerGas: priority, maxFeePerGas: base * 2n + priority };
}

async function waitReceipt(hash, timeoutMs = Number(process.env.DONE_RECEIPT_TIMEOUT_MS || 90000)) {
  const start = Date.now();
  for (;;) {
    const r = await getReceipt(hash);
    if (r) return r;
    if (Date.now() - start > timeoutMs) throw new Error('timeout esperando recibo ' + hash);
    await new Promise((res) => setTimeout(res, 2000));
  }
}

/* ---------- USDG / EIP-3009 ---------- */
const sel = (sig) => '0x' + keccak256(Buffer.from(sig)).subarray(0, 4).toString('hex');
const padAddr = (a) => a.toLowerCase().replace('0x', '').padStart(64, '0');
const padUint = (b) => BigInt(b).toString(16).padStart(64, '0');
const padBytes32 = (h) => h.replace('0x', '').padStart(64, '0');

async function authorizationState(authorizer, nonce) {
  const data = sel('authorizationState(address,bytes32)') + padAddr(authorizer) + padBytes32(nonce);
  const out = await ethCall(USDG, data);
  return BigInt(out) !== 0n;
}

async function usdgBalance(addr) {
  const out = await ethCall(USDG, sel('balanceOf(address)') + padAddr(addr));
  return BigInt(out);
}

function transferWithAuthorizationData({ from, to, value, validAfter, validBefore, nonce, v, r, s }) {
  return sel('transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)')
    + padAddr(from) + padAddr(to) + padUint(value) + padUint(validAfter) + padUint(validBefore)
    + padBytes32(nonce) + padUint(v) + padBytes32(r) + padBytes32(s);
}

/* Verifica una transferencia USDG ya minada: recibo ok, evento Transfer del
   contrato USDG, from/to exactos y monto >= el esperado (se acepta de más;
   nunca de menos). */
const TRANSFER_TOPIC = '0x' + keccak256(Buffer.from('Transfer(address,address,uint256)')).toString('hex');
async function verifyTransferTx(txHash, { from, to, minValue }) {
  const receipt = await getReceipt(txHash);
  if (!receipt) return { ok: false, reason: 'tx without receipt (pending?)' };
  if (receipt.status !== '0x1') return { ok: false, reason: 'transaction reverted' };
  for (const log of receipt.logs || []) {
    if ((log.address || '').toLowerCase() !== USDG.toLowerCase()) continue;
    if (!log.topics || log.topics[0] !== TRANSFER_TOPIC) continue;
    const logFrom = '0x' + log.topics[1].slice(26);
    const logTo = '0x' + log.topics[2].slice(26);
    const rawData = String(log.data || '0x');
    const value = BigInt(rawData.startsWith('0x') ? rawData : '0x' + rawData);
    if (logFrom.toLowerCase() === from.toLowerCase()
      && logTo.toLowerCase() === to.toLowerCase()
      && value >= BigInt(minValue)) {
      return { ok: true, value, blockNumber: receipt.blockNumber };
    }
  }
  return { ok: false, reason: 'no matching USDG Transfer (from/to/amount)' };
}

/* Dominio EIP-712 de USDG (verificado contra DOMAIN_SEPARATOR on-chain). */
const USDG_DOMAIN = { name: 'Global Dollar', version: '1', chainId: CHAIN_ID, verifyingContract: USDG };
const TWA_TYPE = 'TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)';

function domainSeparator() {
  const domainTypeHash = keccak256(Buffer.from('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'));
  return keccak256(Buffer.concat([
    domainTypeHash,
    keccak256(Buffer.from(USDG_DOMAIN.name)),
    keccak256(Buffer.from(USDG_DOMAIN.version)),
    Buffer.from(padUint(CHAIN_ID), 'hex'),
    Buffer.from(padAddr(USDG), 'hex'),
  ]));
}

function twaDigest({ from, to, value, validAfter, validBefore, nonce }) {
  const structHash = keccak256(Buffer.concat([
    keccak256(Buffer.from(TWA_TYPE)),
    Buffer.from(padAddr(from), 'hex'),
    Buffer.from(padAddr(to), 'hex'),
    Buffer.from(padUint(value), 'hex'),
    Buffer.from(padUint(validAfter), 'hex'),
    Buffer.from(padUint(validBefore), 'hex'),
    Buffer.from(padBytes32(nonce), 'hex'),
  ]));
  return keccak256(Buffer.concat([Buffer.from([0x19, 0x01]), domainSeparator(), structHash]));
}

module.exports = {
  RPC_URL, CHAIN_ID, USDG, USDG_DECIMALS, USDG_DOMAIN,
  rpc, ethCall, getReceipt, getTxCount, sendRawTx, gasFees, waitReceipt,
  authorizationState, usdgBalance, transferWithAuthorizationData, verifyTransferTx,
  domainSeparator, twaDigest,
};
