#!/usr/bin/env node
'use strict';
/* Settlement diario (00:00 UTC).
   (a) costos de proveedores del día (tabla de costo estimado por item);
   (b) el 25% del neto sigue su regla de época hacia la bóveda (se informa acá;
       la distribución a stakers la hace server/credits.js en el cierre de época,
       sin mezclar flujos);
   (c) el margen restante se destina a buyback + quema SOLO si hay un router de
       DEX configurado (DONE_DEX_ROUTER) y la tx es real. Sin router no se quema
       ni se publica nada: jamás una quema ficticia para cumplir el horario. */
const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.DONE_DATA_DIR || path.join(__dirname, '..', 'server', 'data');
const ROUTER = String(process.env.DONE_DEX_ROUTER || '').trim();
const DAY = 86400;
const now = Math.floor(Date.now() / 1000);
const start = now - DAY;

/* Costo estimado del proveedor por item, en micro-USDG. */
const COST = {
  'image': 0n,
  'image-pro': 40000n,
  'video-5s': 450000n,
  'voice': 0n,
  'remove-bg': 0n,
  'upscale': 0n,
  'model-3d': 150000n,
};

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
  cost += COST[j.item] || 0n;
  count++;
}

const net = revenue - cost;
const share25 = net > 0n ? (net * 2500n) / 10000n : 0n;
const margin = net - share25;

const entry = {
  day: new Date().toISOString().slice(0, 10),
  jobs: count,
  revenue_micro: revenue.toString(),
  provider_cost_micro: cost.toString(),
  net_micro: net.toString(),
  vault_25_micro: share25.toString(),
  margin_micro: margin.toString(),
  buyback: 'skipped',
  burn_tx: null,
  reason: '',
  at: now,
};

if (revenue === 0n) entry.reason = 'no_revenue';
else if (net <= 0n) entry.reason = 'margin_zero';
else if (margin <= 0n) entry.reason = 'nothing_to_burn';
else if (!ROUTER) entry.reason = 'no_dex_router';
else entry.reason = 'buyback_not_implemented'; /* swap pendiente: sin tx no se publica */

const file = path.join(DATA_DIR, 'settlements.json');
const all = load('settlements.json', []);
all.push(entry);
fs.writeFileSync(file + '.tmp', JSON.stringify(all, null, 2));
fs.renameSync(file + '.tmp', file);
console.log(JSON.stringify(entry));
