'use strict';
/* DONE · persistencia JSON simple (sin dependencias).
   Guarda trabajos, nonces/tx ya usados (anti doble-reclamo) y gasto diario por
   wallet. Un solo proceso escribe; cada guardado es completo y atómico por
   rename.

   Reglas de concurrencia (importantes): todas las funciones de reclamo y de
   tope son SÍNCRONAS. Node atiende una petición a la vez entre dos `await`, así
   que reclamar el nonce/tx y reservar el gasto antes de cualquier llamada a la
   red cierra la ventana de doble cobro. Nunca mover un `await` por delante de
   un `claim*`. */

const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.DONE_DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

function load(name, fallback) {
  const file = path.join(DATA_DIR, name);
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return fallback; }
}
function save(name, obj) {
  const file = path.join(DATA_DIR, name);
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}

const jobs = load('jobs.json', {});                       // jobId -> job
const used = load('used.json', { nonces: {}, txs: {} });  // reclamos de un solo uso
const spend = load('spend.json', {});                     // wallet -> { 'YYYY-MM-DD': microUSDG }
const burns = load('burns.json', []);                     // quema manual registrada

// Reservas en memoria: wallet(lowercase) -> BigInt reservado pero no cobrado aún.
const reserved = new Map();

const day = () => new Date().toISOString().slice(0, 10);
const nowS = () => Math.floor(Date.now() / 1000);

function saveJobs() { save('jobs.json', jobs); }
function saveUsed() { save('used.json', used); }
function saveSpend() { save('spend.json', spend); }
function saveBurns() { save('burns.json', burns); }

/* ---------------- trabajos ---------------- */
function getJob(id) { return (id && jobs[id]) || null; }
function putJob(job) { jobs[job.id] = job; saveJobs(); }
function allJobs() { return Object.values(jobs); }
function countJobs() { return Object.keys(jobs).length; }

/* ---------------- quema manual (registro) ---------------- */
function addBurn(entry) { burns.push(entry); saveBurns(); return entry; }
function allBurns() { return burns; }

/* Borra cotizaciones vencidas y, si sigue habiendo demasiadas, las más viejas
   que nunca se pagaron. Devuelve cuántos trabajos quedaron. */
function prune(maxJobs = 20000) {
  if (countJobs() <= maxJobs) return countJobs();
  const ttl = 3600;
  for (const [id, job] of Object.entries(jobs)) {
    if (job.status === 'quoted' && nowS() - job.createdAt > ttl) delete jobs[id];
  }
  let remaining = countJobs();
  if (remaining > maxJobs) {
    const quoted = Object.values(jobs)
      .filter((j) => j.status === 'quoted')
      .sort((a, b) => a.createdAt - b.createdAt);
    for (const job of quoted) {
      if (remaining <= maxJobs) break;
      delete jobs[job.id];
      remaining--;
    }
  }
  saveJobs();
  return countJobs();
}

/* ---------------- reclamos de un solo uso ---------------- */
/* Devuelve true si el reclamo se tomó. Escribe antes de devolver: sin await. */
function claimNonce(nonce, jobId) {
  if (!nonce) return false;
  const k = String(nonce).toLowerCase();
  if (used.nonces[k]) return false;
  used.nonces[k] = jobId;
  saveUsed();
  return true;
}
function releaseNonce(nonce) {
  const k = String(nonce).toLowerCase();
  if (used.nonces[k]) { delete used.nonces[k]; saveUsed(); }
}
function claimTx(hash, jobId) {
  if (!hash) return false;
  const k = String(hash).toLowerCase();
  if (used.txs[k]) return false;
  used.txs[k] = jobId;
  saveUsed();
  return true;
}
function releaseTx(hash) {
  const k = String(hash).toLowerCase();
  if (used.txs[k]) { delete used.txs[k]; saveUsed(); }
}
const nonceUsed = (nonce) => Boolean(used.nonces[String(nonce || '').toLowerCase()]);
const txUsed = (hash) => Boolean(used.txs[String(hash || '').toLowerCase()]);

/* ---------------- tope diario ---------------- */
function spentToday(wallet) {
  const w = String(wallet).toLowerCase();
  return BigInt((spend[w] || {})[day()] || '0');
}
function reservedFor(wallet) {
  return reserved.get(String(wallet).toLowerCase()) || 0n;
}
/* Atómico: mira lo cobrado + lo reservado + este trabajo contra el tope. */
function authorizeSpend(wallet, micro, capMicro) {
  const w = String(wallet).toLowerCase();
  const amount = BigInt(micro);
  if (spentToday(w) + reservedFor(w) + amount > BigInt(capMicro)) return false;
  reserved.set(w, reservedFor(w) + amount);
  return true;
}
/* La reserva pasa a gasto cobrado (después de liquidar de verdad). */
function commitSpend(wallet, micro) {
  const w = String(wallet).toLowerCase();
  const amount = BigInt(micro);
  const left = reservedFor(w) - amount;
  if (left > 0n) reserved.set(w, left); else reserved.delete(w);
  spend[w] = spend[w] || {};
  const d = day();
  spend[w][d] = (BigInt(spend[w][d] || '0') + amount).toString();
  saveSpend();
}
/* El cobro no ocurrió: se libera la reserva. */
function releaseSpend(wallet, micro) {
  const w = String(wallet).toLowerCase();
  const left = reservedFor(w) - BigInt(micro);
  if (left > 0n) reserved.set(w, left); else reserved.delete(w);
}

module.exports = {
  DATA_DIR,
  getJob, putJob, allJobs, countJobs, prune,
  addBurn, allBurns,
  claimNonce, releaseNonce, nonceUsed,
  claimTx, releaseTx, txUsed,
  spentToday, reservedFor, authorizeSpend, commitSpend, releaseSpend,
};
