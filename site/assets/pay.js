/* DONE · un botón: conecta MetaMask, paga en USDG y recibe el archivo.
   Sin librerías. Una sola transacción del comprador (transfer de USDG);
   el servidor verifica el evento on-chain, entrega y ancla el recibo. */
(function () {
  'use strict';

  var TREASURY = '0x734534DD5F32973d8Eb99b447D5Eb326dBd933e9';
  var USDG = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';
  var CHAIN_HEX = '0x1237';
  var CHAIN_INFO = {
    chainId: CHAIN_HEX,
    chainName: 'Robinhood Chain',
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: ['https://rpc.mainnet.chain.robinhood.com'],
    blockExplorerUrls: ['https://robinhoodchain.blockscout.com'],
  };
  var EXPLORER = 'https://robinhoodchain.blockscout.com';

  var btn = document.getElementById('payBtn');
  var line = document.getElementById('payStatusLine');
  var need = document.getElementById('needFunds');
  var result = document.getElementById('payResult');
  var meta = document.getElementById('payStatus');
  var img = document.getElementById('payImg');
  var rcEl = document.getElementById('payReceipt');
  var dlEl = document.getElementById('payDownload');
  var recheck = document.getElementById('recheckBtn');
  var stepsEl = document.getElementById('buySteps');
  if (!btn) return;

  var prices = {};
  var busy = false;
  var baseLabel = 'Pay with USDG · get the file';

  function say(msg, kind) {
    if (!line) return;
    line.textContent = msg || '';
    line.className = 'paystatus' + (kind ? ' ' + kind : '');
  }

  function step(name, state) {
    var li = stepsEl && stepsEl.querySelector('li[data-k="' + name + '"]');
    if (li) li.className = state || '';
  }

  function label(price) {
    baseLabel = price ? 'Pay ' + price + ' USDG · get the file' : 'Pay with USDG · get the file';
    if (!busy) btn.textContent = baseLabel;
  }

  function currentJob() {
    var el = document.querySelector('.chipjob[aria-pressed="true"]');
    return el ? el.getAttribute('data-job') : 'image';
  }

  fetch('/api/jobs').then(function (r) { return r.json(); }).then(function (d) {
    (d.jobs || []).forEach(function (j) {
      prices[j.id] = j.price_usdg;
      var chip = document.querySelector('.chipjob[data-job="' + j.id + '"] .jp');
      if (chip && typeof j.price_usdg === 'number') chip.textContent = j.price_usdg.toFixed(2) + ' USDG';
    });
    label(prices[currentJob()]);
  }).catch(function () { label(null); });

  document.addEventListener('click', function (e) {
    if (!e.target || !e.target.closest) return;
    var chip = e.target.closest('.chipjob');
    if (chip) setTimeout(function () { label(prices[currentJob()]); }, 0);
  });

  function eth(method, params) {
    if (!window.ethereum) return Promise.reject(new Error('no_wallet'));
    return window.ethereum.request({ method: method, params: params });
  }

  function ensureChain() {
    return eth('eth_chainId').then(function (c) {
      if (String(c).toLowerCase() === CHAIN_HEX) return null;
      say('Switching your wallet to Robinhood Chain…');
      return eth('wallet_switchEthereumChain', [{ chainId: CHAIN_HEX }]).catch(function (err) {
        if (err && err.code === 4902) return eth('wallet_addEthereumChain', [CHAIN_INFO]);
        throw err;
      });
    });
  }

  function usdgBalance(addr) {
    var data = '0x70a08231' + addr.toLowerCase().slice(2).padStart(64, '0');
    return eth('eth_call', [{ to: USDG, data: data }, 'latest']).then(function (r) { return BigInt(r); });
  }

  function transferData(amountMicro) {
    return '0xa9059cbb'
      + TREASURY.toLowerCase().slice(2).padStart(64, '0')
      + BigInt(amountMicro).toString(16).padStart(64, '0');
  }

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  async function payWithRetry(jobId, txHash) {
    for (var i = 0; i < 40; i++) {
      var r = await fetch('/api/jobs/' + jobId + '/pay', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method: 'transfer', txHash: txHash }),
      });
      var d = await r.json().catch(function () { return {}; });
      if (r.ok) return d;
      if (d.error === 'payment_not_verified' && /without receipt/i.test(String(d.reason || ''))) {
        await sleep(3000);
        continue;
      }
      throw new Error(d.error || ('http_' + r.status));
    }
    throw new Error('tx_not_mined');
  }

  async function poll(jobId) {
    for (var i = 0; i < 150; i++) {
      var r = await fetch('/api/jobs/' + jobId);
      var j = await r.json();
      if (j.status === 'delivered' && j.output) return j;
      if (j.status === 'refund_pending' || j.status === 'refunded') return j;
      await sleep(2500);
    }
    return null;
  }

  function humanError(e) {
    var code = e && e.code;
    var msg = String((e && e.message) || e || '');
    if (msg === 'no_wallet') return 'No wallet found. Open this page in a browser with MetaMask (or unlock the extension) and try again.';
    if (code === 4001 || /reject|denied|cancel/i.test(msg)) return 'You cancelled the request in your wallet. Nothing was charged.';
    if (code === -32002) return 'MetaMask already has a pending request. Open the extension and finish it.';
    if (code === 4100) return 'Your wallet is locked. Unlock MetaMask and try again.';
    if (msg === 'insufficient_credit') return 'Not enough credit.';
    return 'Something went wrong: ' + msg;
  }

  async function run() {
    if (busy) return;
    busy = true;
    need.hidden = true;
    result.hidden = true;
    if (dlEl) dlEl.hidden = true;
    say('Starting…');
    btn.disabled = true;
    btn.textContent = 'Connecting…';

    try {
      if (!window.ethereum) throw new Error('no_wallet');

      var accounts = await eth('eth_requestAccounts');
      var wallet = String(accounts[0]).toLowerCase();
      step('connect', 'done');
      say('Wallet connected: ' + wallet.slice(0, 6) + '…' + wallet.slice(-4));

      await ensureChain();
      step('network', 'done');

      say('Asking the counter for a price…');
      var prompt = (document.getElementById('prompt') || {}).value || '';
      var qr = await fetch('/api/jobs/' + currentJob() + '/quote', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ wallet: wallet, prompt: prompt }),
      });
      var q = await qr.json();
      /* 402 es la respuesta correcta de una cotización: trae el precio. */
      if ((!qr.ok && qr.status !== 402) || !q.accepts || !q.accepts[0]) {
        throw new Error(q.error || 'quote_failed');
      }
      var amount = BigInt(q.accepts[0].amount);
      var priceTxt = (Number(amount) / 1e6).toFixed(2);
      label(priceTxt);

      say('Checking your USDG…');
      var bal = await usdgBalance(wallet);
      if (bal < amount) {
        step('funds', 'todo');
        need.hidden = false;
        say('You need ' + priceTxt + ' USDG and you have ' + (Number(bal) / 1e6).toFixed(2) + '. Bridge USDC below and come back.', 'err');
        return;
      }
      step('funds', 'done');

      say('Confirm the ' + priceTxt + ' USDG payment in your wallet…');
      btn.textContent = 'Confirm in wallet…';
      var stillPending = true;
      setTimeout(function () {
        if (stillPending) {
          say('Your wallet should be asking for confirmation. If you don’t see it, open the MetaMask extension — and if the wallet is locked, unlock it and press the button again.', 'err');
        }
      }, 20000);
      var txHash = await eth('eth_sendTransaction', [{
        from: wallet,
        to: USDG,
        data: transferData(amount),
      }]);
      stillPending = false;
      say('Transaction sent. Waiting for the chain…');

      var paid = await payWithRetry(q.job_id, txHash);
      step('deliver', 'done');

      say(currentJob() === 'video-5s' ? 'Making your video… this can take up to 5 minutes.' : 'Making your file…');
      var job = await poll(q.job_id);
      if (!job) { say('Paid, but delivery is taking longer. Job id: ' + q.job_id, 'err'); return; }
      if (job.status !== 'delivered' || !job.output) { say('Paid, but delivery failed. The job is marked for refund.', 'err'); return; }

      var out = String(job.output);
      var isImage = /\.(png|jpe?g|webp|gif)$/i.test(out);
      if (isImage) {
        img.src = out;
        img.hidden = false;
      } else {
        img.hidden = true;
        img.removeAttribute('src');
      }
      if (dlEl) {
        var extMatch = out.match(/\.(png|jpe?g|webp|gif|mp4|mp3|wav|glb|gltf)$/i);
        var ext = extMatch ? extMatch[0] : '.bin';
        dlEl.href = out;
        dlEl.setAttribute('download', 'done-' + currentJob() + '-' + q.job_id + ext);
        dlEl.hidden = false;
      }
      rcEl.href = EXPLORER + '/tx/' + txHash;
      meta.textContent = 'delivered · ' + priceTxt + ' USDG';
      result.hidden = false;
      loadInbox();
      say('Done. Your file is below, with its receipt on-chain.', 'ok');
      btn.textContent = 'Buy another';
    } catch (e) {
      say(humanError(e), 'err');
    } finally {
      busy = false;
      btn.disabled = false;
      if (btn.textContent === 'Connecting…' || btn.textContent === 'Confirm in wallet…') btn.textContent = baseLabel;
    }
  }

  /* ---------- inbox: lo que se pagó cae acá, por wallet ---------- */
  function inboxWallet() {
    var el = document.getElementById('wallet');
    var v = el ? String(el.value || '').trim() : '';
    return /^0x[0-9a-fA-F]{40}$/.test(v) ? v.toLowerCase() : null;
  }

  function renderInbox(files) {
    var list = document.getElementById('inboxList');
    var empty = document.getElementById('inboxEmpty');
    var badge = document.getElementById('inboxBadge');
    if (!list) return;
    list.innerHTML = '';
    if (badge) badge.textContent = files.length ? String(files.length) + (files.length === 1 ? ' file' : ' files') : 'empty';
    if (empty) empty.hidden = files.length > 0;
    files.forEach(function (f) {
      var out = String(f.output || '');
      var isImg = /\.(png|jpe?g|webp|gif)$/i.test(out);
      var li = document.createElement('li');
      var thumb;
      if (isImg) {
        thumb = document.createElement('img');
        thumb.src = out;
        thumb.alt = 'delivered file';
      } else {
        thumb = document.createElement('div');
        thumb.textContent = String(f.item || 'file').replace('-5s', '').slice(0, 6);
      }
      thumb.className = 'ib-thumb';
      var body = document.createElement('div');
      body.className = 'ib-body';
      var name = document.createElement('div');
      name.className = 'ib-name';
      name.textContent = String(f.item || 'file') + ' · ' + String(f.job_id || '');
      var meta = document.createElement('div');
      meta.className = 'ib-meta';
      meta.textContent = String(f.amount_usdg || '?') + ' USDG' + (f.delivered_at ? ' · ' + new Date(f.delivered_at * 1000).toLocaleString() : '');
      body.appendChild(name);
      body.appendChild(meta);
      var dl = document.createElement('a');
      dl.className = 'ib-dl';
      dl.href = out;
      dl.textContent = 'download';
      dl.setAttribute('download', out.split('/').pop() || 'file');
      li.appendChild(thumb);
      li.appendChild(body);
      li.appendChild(dl);
      list.appendChild(li);
    });
  }

  function loadInbox() {
    var w = inboxWallet();
    var list = document.getElementById('inboxList');
    var empty = document.getElementById('inboxEmpty');
    var badge = document.getElementById('inboxBadge');
    if (!w) {
      if (list) list.innerHTML = '';
      if (badge) badge.textContent = '—';
      if (empty) { empty.hidden = false; empty.textContent = 'Connect or type a wallet to see its files.'; }
      return;
    }
    if (empty) empty.hidden = true;
    fetch('/api/me/' + w).then(function (r) { return r.json(); }).then(function (d) {
      renderInbox(d.files || []);
    }).catch(function () { if (badge) badge.textContent = '—'; });
  }

  var walletEl = document.getElementById('wallet');
  if (walletEl) {
    walletEl.addEventListener('change', loadInbox);
    walletEl.addEventListener('input', function () {
      clearTimeout(walletEl._inboxT);
      walletEl._inboxT = setTimeout(loadInbox, 500);
    });
  }
  setTimeout(loadInbox, 700);

  btn.addEventListener('click', run);
  if (recheck) recheck.addEventListener('click', function () { need.hidden = true; run(); });
})();
