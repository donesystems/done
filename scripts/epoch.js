#!/usr/bin/env node
'use strict';
/* DONE — cierre de época de WORK CREDIT (fase 2).
   Pensado para un systemd timer semanal. No escribe el ledger: pide el cierre
   al servidor, que es el único dueño del estado.

   Uso:
     DONE_URL=https://done.systems DONE_ADMIN_TOKEN=... node scripts/epoch.js

   Sale con 0 si la fase 2 está apagada (nada que hacer). */

const BASE = String(process.env.DONE_URL || 'http://127.0.0.1:8790').replace(/\/+$/, '');
const TOKEN = String(process.env.DONE_ADMIN_TOKEN || '').trim();

(async () => {
  const health = await (await fetch(BASE + '/api/health')).json();
  const credits = health.credits || {};
  if (!credits.enabled) {
    console.log('phase_2_off: nada que cerrar (credits.enabled=false)');
    return;
  }
  if (!TOKEN) {
    console.error('falta DONE_ADMIN_TOKEN');
    process.exit(2);
  }
  const res = await fetch(BASE + '/api/admin/credits/close-epoch', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-done-admin': TOKEN },
    body: '{}',
  });
  const body = await res.json().catch(() => ({}));
  if (res.status === 409) {
    /* nada que cerrar todavía: la ventana sigue abierta o no hubo ingresos */
    console.log('nada_que_cerrar: ' + (body.error || '409'));
    return;
  }
  if (!res.ok) {
    console.error('close_epoch_failed', res.status, body);
    process.exit(1);
  }
  const ep = body.epoch || {};
  console.log(JSON.stringify({
    closed: ep.id,
    revenue_micro: ep.revenue_micro,
    minted_micro: ep.minted_micro,
    distributed_micro: ep.distributed_micro,
    funding_hash: ep.funding_hash,
  }));
})().catch((e) => { console.error('ERROR', e.message); process.exit(1); });
