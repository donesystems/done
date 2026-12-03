'use strict';
/* DONE — staking de fase 2 sin contrato propio.
   El holder firma una attestation EIP-712 (Stake) con su wallet y el servidor:
     1) recupera el firmante y exige que sea la wallet declarada;
     2) lee balanceOf(wallet) del token en la cadena y exige que cubra el monto.
   Así el stake es verificable sin desplegar un contrato de staking, y al cierre
   de época el peso se ajusta al saldo real (si movió los tokens, no acumula).
   Nada de esto está activo con DONE_CREDITS_ENABLED apagado. */

const { keccak256 } = require('./keccak');
const chain = require('./chain');
const { recoverFromDigest } = require('./crypto');

const TOKEN = (() => {
  const v = String(process.env.DONE_TOKEN_CA || '').trim().toLowerCase();
  return /^0x[0-9a-f]{40}$/.test(v) ? v : null;
})();

const DOMAIN_NAME = process.env.DONE_TOKEN_NAME || 'DONE';
const DOMAIN_VERSION = process.env.DONE_TOKEN_VERSION || '1';
const STAKE_TYPE = 'Stake(address wallet,uint256 amount,uint256 deadline)';
const SEVEN_DAYS = 7 * 24 * 3600;

const sel = (sig) => '0x' + keccak256(Buffer.from(sig)).subarray(0, 4).toString('hex');
const padAddr = (a) => a.toLowerCase().replace('0x', '').padStart(64, '0');
const padUint = (b) => BigInt(b).toString(16).padStart(64, '0');

function domainSeparator() {
  const typeHash = keccak256(Buffer.from('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'));
  return keccak256(Buffer.concat([
    typeHash,
    keccak256(Buffer.from(DOMAIN_NAME)),
    keccak256(Buffer.from(DOMAIN_VERSION)),
    Buffer.from(padUint(chain.CHAIN_ID), 'hex'),
    Buffer.from(padAddr(TOKEN), 'hex'),
  ]));
}

function stakeDigest({ wallet, amount, deadline }) {
  const structHash = keccak256(Buffer.concat([
    keccak256(Buffer.from(STAKE_TYPE)),
    Buffer.from(padAddr(wallet), 'hex'),
    Buffer.from(padUint(amount), 'hex'),
    Buffer.from(padUint(deadline), 'hex'),
  ]));
  return keccak256(Buffer.concat([Buffer.from([0x19, 0x01]), domainSeparator(), structHash]));
}

/* Verifica la attestation y el saldo. Devuelve { ok, error, amount, balance }. */
async function verifyAttestation({ wallet, amount, deadline, signature }) {
  if (!TOKEN) return { ok: false, error: 'token_not_configured' };
  const w = String(wallet || '').toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(w)) return { ok: false, error: 'bad_wallet' };

  let amt;
  try { amt = BigInt(amount); } catch { return { ok: false, error: 'bad_amount' }; }
  if (amt <= 0n) return { ok: false, error: 'bad_amount' };

  const dl = Number(deadline);
  const nowS = Math.floor(Date.now() / 1000);
  if (!deadline || !signature) return { ok: false, error: 'missing_attestation' };
  if (!Number.isFinite(dl) || dl <= nowS) return { ok: false, error: 'attestation_expired' };
  if (dl > nowS + SEVEN_DAYS + 3600) return { ok: false, error: 'deadline_too_far' };

  const sig = signature || {};
  const v = Number(sig.v);
  const r = String(sig.r || '');
  const s = String(sig.s || '');
  if (!(v === 27 || v === 28 || v === 0 || v === 1) || !/^0x[0-9a-fA-F]{64}$/.test(r) || !/^0x[0-9a-fA-F]{64}$/.test(s)) {
    return { ok: false, error: 'bad_signature_shape' };
  }
  const SECP_N = BigInt('0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141');
  if (BigInt(s) > SECP_N / 2n) return { ok: false, error: 'high_s_signature' };

  let signer;
  try {
    signer = recoverFromDigest(stakeDigest({ wallet: w, amount: amt, deadline: dl }), v, r, s).toLowerCase();
  } catch (e) {
    return { ok: false, error: 'bad_signature', reason: e.message };
  }
  if (signer !== w) return { ok: false, error: 'signer_mismatch' };

  const balance = await balanceOf(w);
  if (balance < amt) {
    return { ok: false, error: 'insufficient_token_balance', balance: balance.toString(), required: amt.toString() };
  }
  return { ok: true, amount: amt, balance };
}

/* balanceOf(address) del token, vía eth_call. */
async function balanceOf(wallet) {
  if (!TOKEN) return 0n;
  const out = await chain.ethCall(TOKEN, sel('balanceOf(address)') + padAddr(wallet));
  if (!out || out === '0x') return 0n;
  return BigInt(out);
}

module.exports = { TOKEN, verifyAttestation, balanceOf, stakeDigest, domainSeparator, STAKE_TYPE };
