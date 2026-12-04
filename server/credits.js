'use strict';
/* DONE — ledger de WORK CREDIT (fase 2, apagado por defecto).
   1 crédito = 1 USDG = $1 de trabajo al precio fijo del menú. Saldo interno,
   intransferible, sin mercado secundario. Se financia con el 75% del margen
   neto (precio − costo del proveedor) del mostrador y se reparte pro-rata por
   monto × tiempo en épocas de 7 días. El otro 25% va al buyback-and-burn. No es
   un token ni devenga interés.

   Todo se deriva del log de eventos (stakes y unstakes) para que el peso de
   una época sea auditable: peso = ∫ monto(t) dt sobre la ventana de la época,
   con monto = 0 durante el cooldown. */

const fs = require('fs');
const path = require('path');
const { keccak256 } = require('./keccak');
const catalog = require('./catalog');

const DATA_DIR = process.env.DONE_DATA_DIR || path.join(__dirname, 'data');
const FILE = path.join(DATA_DIR, 'credits.json');
const EPOCH_S = 7 * 24 * 3600;
const COOLDOWN_S = 7 * 24 * 3600;
const SHARE_BPS = (() => {
  const n = Number(process.env.DONE_CREDIT_SHARE_BPS || 7500);
  return Number.isInteger(n) && n > 0 && n <= 10000 ? n : 7500;
})();

const empty = () => ({ version: 1, positions: {}, balances: {}, events: [], epochs: [], revenue: [] });

let state = load();

function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return { ...empty(), ...raw };
  } catch { return empty(); }
}

function save() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, FILE);
}

const isAddr = (a) => typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a);
const now = () => Math.floor(Date.now() / 1000);

function positionOf(wallet) {
  const p = state.positions[wallet];
  if (!p) return { amount: '0', since: null, cooldownUntil: null };
  return p;
}

function stake(wallet, amount) {
  const w = String(wallet).toLowerCase();
  if (!isAddr(w)) return { ok: false, error: 'bad_wallet' };
  let amt;
  try { amt = BigInt(amount); } catch { return { ok: false, error: 'bad_amount' }; }
  if (amt <= 0n) return { ok: false, error: 'bad_amount' };

  const t = now();
  const p = state.positions[w] || { amount: '0', since: t, cooldownUntil: null };
  p.amount = (BigInt(p.amount) + amt).toString();
  p.cooldownUntil = null; /* stakear cancela el cooldown */
  state.positions[w] = p;
  state.events.push({ type: 'stake', wallet: w, amount: amt.toString(), at: t });
  save();
  return { ok: true, position: p };
}

function unstake(wallet) {
  const w = String(wallet).toLowerCase();
  const p = state.positions[w];
  if (!p || BigInt(p.amount) === 0n) return { ok: false, error: 'nothing_staked' };
  const t = now();
  const until = t + COOLDOWN_S;
  p.cooldownUntil = Math.max(Number(p.cooldownUntil || 0), until);
  state.events.push({ type: 'unstake', wallet: w, amount: p.amount, at: t });
  save();
  return { ok: true, cooldown_until: p.cooldownUntil };
}

/* Peso = monto × segundos, replayando el log. Durante el cooldown el monto
   efectivo es 0. */
function weightOf(wallet, startS, endS) {
  const events = state.events.filter((e) => e.wallet === wallet && e.at < endS);
  let amount = 0n;
  let last = startS;
  let weight = 0n;
  for (const e of events) {
    if (e.at <= startS) {
      amount = e.type === 'stake' ? amount + BigInt(e.amount) : 0n;
      continue;
    }
    if (amount > 0n) weight += amount * BigInt(e.at - last);
    last = e.at;
    amount = e.type === 'stake' ? amount + BigInt(e.amount) : 0n;
  }
  if (amount > 0n) weight += amount * BigInt(endS - last);
  return weight;
}

function recordRevenue({ job, wallet, amountMicro, kind, item }) {
  const amt = BigInt(amountMicro);
  if (amt <= 0n) return;
  state.revenue.push({ job, wallet: String(wallet).toLowerCase(), amount: amt.toString(), kind, item, at: now() });
  save();
}

function epochWindow() {
  const last = state.epochs[state.epochs.length - 1];
  const start = last ? last.end : (state.revenue.length ? Math.min(...state.revenue.map((r) => r.at)) : now());
  return { start, end: start + EPOCH_S };
}

/* Ingreso neto de la ventana: precio − costo estimado del proveedor por
   trabajo. El split 75/25 se aplica sobre este neto, no sobre el bruto. */
function revenueIn(startS, endS) {
  let net = 0n;
  for (const r of state.revenue) {
    if (r.at < startS || r.at >= endS) continue;
    const body = BigInt(r.amount) - catalog.costOf(r.item);
    net += r.kind === 'refund' ? -body : body;
  }
  return net < 0n ? 0n : net;
}

/* Cierra la época: mintea exactamente el 75% del ingreso NETO de la ventana
   (precio − costo del proveedor) y reparte pro-rata. El otro 25% queda para el
   buyback-and-burn del settlement diario. El redondeo queda como reserva.
   `balances` (opcional) ajusta el peso al saldo real del token al cierre: si
   el holder movió los tokens, su peso baja en proporción. */
function closeEpoch(balances) {
  const { start, end } = epochWindow();
  const revenue = revenueIn(start, end);
  const minted = (revenue * BigInt(SHARE_BPS)) / 10000n;

  const wallets = [...new Set(state.events.map((e) => e.wallet))];
  const weights = {};
  let total = 0n;
  for (const w of wallets) {
    let weight = weightOf(w, start, end);
    const staked = BigInt(positionOf(w).amount || '0');
    if (weight > 0n && balances && balances[w] !== undefined && staked > 0n) {
      const bal = BigInt(balances[w]);
      if (bal < staked) weight = (weight * bal) / staked;
    }
    if (weight > 0n) { weights[w] = weight.toString(); total += weight; }
  }

  const shares = {};
  let distributed = 0n;
  if (total > 0n && minted > 0n) {
    for (const [w, weight] of Object.entries(weights)) {
      const share = (minted * BigInt(weight)) / total;
      if (share > 0n) { shares[w] = share.toString(); distributed += share; }
    }
  }

  const id = state.epochs.length + 1;
  const body = {
    id, start, end, revenue_micro: revenue.toString(), minted_micro: minted.toString(),
    distributed_micro: distributed.toString(), share_bps: SHARE_BPS,
    weights, shares, closed_at: now(),
  };
  const fundingHash = '0x' + keccak256(Buffer.from(JSON.stringify(body))).toString('hex');
  const epoch = { ...body, funding_hash: fundingHash, claimed: {} };
  state.epochs.push(epoch);
  save();
  return epoch;
}

function claim(wallet, epochId) {
  const w = String(wallet).toLowerCase();
  const epoch = state.epochs.find((e) => e.id === Number(epochId));
  if (!epoch) return { ok: false, error: 'unknown_epoch' };
  const share = epoch.shares[w];
  if (!share) return { ok: false, error: 'nothing_to_claim' };
  if (epoch.claimed[w]) return { ok: false, error: 'already_claimed' };
  epoch.claimed[w] = share;
  state.balances[w] = (BigInt(state.balances[w] || '0') + BigInt(share)).toString();
  save();
  return { ok: true, credited: share, balance: state.balances[w] };
}

function balanceOf(wallet) {
  return BigInt(state.balances[String(wallet).toLowerCase()] || '0');
}

/* Canje: debita crédito por un trabajo. Sin saldo, no cobra. */
function redeem(wallet, amountMicro, jobId) {
  const w = String(wallet).toLowerCase();
  const amount = BigInt(amountMicro);
  const bal = balanceOf(w);
  if (amount <= 0n || bal < amount) return { ok: false, error: 'insufficient_credit', balance: bal.toString() };
  state.balances[w] = (bal - amount).toString();
  save();
  return { ok: true, balance: state.balances[w], job: jobId };
}

function summary(wallet) {
  const w = String(wallet).toLowerCase();
  const p = positionOf(w);
  const epochs = state.epochs.map((e) => ({
    id: e.id, start: e.start, end: e.end,
    share_micro: e.shares[w] || '0',
    claimed: Boolean(e.claimed[w]),
    funding_hash: e.funding_hash,
  }));
  return {
    wallet: w,
    balance_micro: state.balances[w] || '0',
    stake: { amount: p.amount, since: p.since, cooldown_until: p.cooldownUntil || null, in_cooldown: Boolean(p.cooldownUntil && p.cooldownUntil > now()) },
    epochs,
  };
}

function epochList() {
  return state.epochs.map((e) => ({
    id: e.id, start: e.start, end: e.end,
    revenue_micro: e.revenue_micro, minted_micro: e.minted_micro,
    distributed_micro: e.distributed_micro, share_bps: e.share_bps,
    funding_hash: e.funding_hash, closed_at: e.closed_at,
  }));
}

function previewWindow() {
  const { start, end } = epochWindow();
  return { start, end, revenue_micro: revenueIn(start, end).toString() };
}

function stakers() {
  return [...new Set(state.events.map((e) => e.wallet))];
}

module.exports = {
  stake, unstake, closeEpoch, claim, redeem, recordRevenue,
  balanceOf, summary, epochList, positionOf, weightOf, stakers, previewWindow,
  SHARE_BPS, EPOCH_S, COOLDOWN_S,
  /* solo tests */
  _reset() { state = empty(); save(); },
};

