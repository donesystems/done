#!/usr/bin/env node
'use strict';
/* Settlement diario (00:00 UTC).
   1. costos de proveedores del día (tabla de costo estimado por item);
   2. el NETO (precio − costo) se parte 75/25:
      - 75% → bóveda, para los stakers (lo distribuye credits.js en su época);
      - 25% → buyback + quema, en esta misma ventana.
   Los costos operativos (gas, hosting) los cubre el dueño, no el ingreso.
   El swap de la quema SOLO corre si hay un router de DEX configurado
   (DONE_DEX_ROUTER) y la tx es real: sin router no se quema ni se publica
   nada. Jamás una quema ficticia para cumplir el horario. */
const fs = require('fs');
const path = require('path');
const catalog = require('../server/catalog');

const DATA_DIR = process.env.DONE_DATA_DIR || path.join(__dirname, '..', 'server', 'data');
const ROUTER = String(process.env.DONE_DEX_ROUTER || '').trim();
const DAY = 86400;
const now = Math.floor(Date.now() / 1000);
const start = now - DAY;

function load(name, fb) {
  try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, name), 'utf8')); }
  catch { return fb; }
}

const jobs = load('jobs.json', {});
let revenue = 0n;
let cost = 0n;
let count = 0;
for (const j of Object.values(jobs)) {
  if (j.status !== 'delivered' || !j.paidAt || j.paidAt < start) continue;
  revenue += BigInt(j.amountMicro || 0);
  cost += catalog.costOf(j.item);
  count++;
}

const net = revenue - cost;
const share75 = net > 0n ? (net * 7500n) / 10000n : 0n;
const burn25 = net - share75;

const entry = {
  day: new Date().toISOString().slice(0, 10),
  jobs: count,
  revenue_micro: revenue.toString(),
  provider_cost_micro: cost.toString(),
  net_micro: net.toString(),
  vault_75_micro: share75.toString(),
  burn_25_micro: burn25.toString(),
  buyback: 'skipped',
  burn_tx: null,
  reason: '',
  at: now,
};

if (revenue === 0n) entry.reason = 'no_revenue';
else if (net <= 0n) entry.reason = 'margin_zero';
else if (burn25 <= 0n) entry.reason = 'nothing_to_burn';
else if (!ROUTER) entry.reason = 'no_dex_router';
else entry.reason = 'buyback_not_implemented'; /* swap pendiente: sin tx no se publica */

const file = path.join(DATA_DIR, 'settlements.json');
const all = load('settlements.json', []);
all.push(entry);
fs.writeFileSync(file + '.tmp', JSON.stringify(all, null, 2));
fs.renameSync(file + '.tmp', file);
console.log(JSON.stringify(entry));
