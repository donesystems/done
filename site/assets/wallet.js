/* DONE · botón de wallet del header.
   EIP-1193 puro (sin librerías): conecta, cambia a Robinhood Chain si hace falta,
   muestra la cuenta y la deja precargada en la demo. Sin wallet, explica. */
(function () {
  'use strict';

  var btn = document.getElementById('walletBtn');
  var label = document.getElementById('walletLabel');
  if (!btn || !label) return;

  var menu = document.getElementById('walletMenu');
  var addrEl = document.getElementById('wAddr');
  var copyEl = document.getElementById('wCopy');
  var expEl = document.getElementById('wExplorer');
  var switchEl = document.getElementById('wSwitch');
  var discEl = document.getElementById('wDisconnect');
  var toast = document.getElementById('toast');
  var input = document.getElementById('wallet');

  var CHAIN_HEX = '0x1237'; /* 4663 */
  var CHAIN_INFO = {
    chainId: CHAIN_HEX,
    chainName: 'Robinhood Chain',
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: ['https://rpc.mainnet.chain.robinhood.com'],
    blockExplorerUrls: ['https://robinhoodchain.blockscout.com']
  };
  var EXPLORER = 'https://robinhoodchain.blockscout.com/address/';

  var account = null;
  var chainId = null;
  var busy = false;
  var toastTimer = 0;

  function short(a) { return a.slice(0, 6) + '…' + a.slice(-4); }

  function say(msg) {
    if (!toast) return;
    toast.textContent = msg;
    toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toast.classList.remove('show'); }, 4600);
  }

  function setMenu(open) {
    if (!menu) return;
    menu.setAttribute('data-open', open ? 'true' : 'false');
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  function isRightChain() {
    return !chainId || chainId.toLowerCase() === CHAIN_HEX;
  }

  function render() {
    btn.classList.remove('on', 'wrong');
    if (!account) {
      label.textContent = 'Connect wallet';
      if (addrEl) addrEl.textContent = '—';
      btn.disabled = false;
      return;
    }
    if (!isRightChain()) {
      label.textContent = 'Switch network';
      btn.classList.add('wrong');
    } else {
      label.textContent = short(account);
      btn.classList.add('on');
    }
    if (addrEl) addrEl.textContent = account;
    if (expEl) expEl.href = EXPLORER + account;
    if (input && !input.value.trim()) input.value = account;
  }

  async function wantChain() {
    if (!window.ethereum) return;
    try {
      await window.ethereum.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: CHAIN_HEX }] });
      say('Network switched to Robinhood Chain.');
    } catch (err) {
      if (err && (err.code === 4902 || err.code === -32603)) {
        try {
          await window.ethereum.request({ method: 'wallet_addEthereumChain', params: [CHAIN_INFO] });
          say('Robinhood Chain added to your wallet.');
        } catch (err2) {
          say('Add Robinhood Chain in your wallet to continue.');
        }
      } else if (err && err.code === 4001) {
        say('Network switch rejected in the wallet.');
      } else {
        say('Switch your wallet to Robinhood Chain (4663) to continue.');
      }
    }
    try { chainId = await window.ethereum.request({ method: 'eth_chainId' }); } catch (e) {}
  }

  async function connect() {
    if (!window.ethereum) {
      say('No wallet detected in this browser. Install MetaMask, or paste your address in the demo below.');
      return;
    }
    if (busy) return;
    busy = true;
    btn.disabled = true;
    label.textContent = 'Connecting…';
    try {
      var accs = await window.ethereum.request({ method: 'eth_requestAccounts' });
      account = (accs && accs[0]) || null;
      chainId = await window.ethereum.request({ method: 'eth_chainId' });
      if (account && !isRightChain()) await wantChain();
      render();
      if (account) say('Wallet connected. Your address is filled in below.');
    } catch (err) {
      if (err && err.code === 4001) say('Connection rejected in the wallet.');
      else say('The wallet could not connect. Try again.');
      render();
    } finally {
      busy = false;
      btn.disabled = false;
    }
  }

  btn.addEventListener('click', function () {
    if (!account) { connect(); return; }
    if (!isRightChain()) { wantChain().then(render); return; }
    setMenu(btn.getAttribute('aria-expanded') !== 'true');
  });

  if (copyEl) {
    copyEl.addEventListener('click', async function () {
      if (!account) return;
      try {
        await navigator.clipboard.writeText(account);
        say('Address copied.');
      } catch (e) { say('Could not copy. Select the address manually.'); }
      setMenu(false);
    });
  }

  if (switchEl) {
    switchEl.addEventListener('click', async function () {
      if (!window.ethereum) return;
      try {
        /* EIP-2255: reabre el selector de cuentas de la billetera (Phantom/MetaMask). */
        if (window.ethereum.request) {
          await window.ethereum.request({ method: 'wallet_requestPermissions', params: [{ eth_accounts: {} }] });
        }
        var accs = await window.ethereum.request({ method: 'eth_accounts' });
        account = (accs && accs[0]) || null;
        chainId = await window.ethereum.request({ method: 'eth_chainId' });
        if (account && !isRightChain()) await wantChain();
        render();
        say(account ? 'Account switched.' : 'No account selected.');
      } catch (err) {
        if (err && err.code === 4001) say('Switch cancelled in the wallet.');
        else say('Open your wallet and pick another account.');
      }
      setMenu(false);
    });
  }

  if (discEl) {
    discEl.addEventListener('click', function () {
      account = null;
      chainId = null;
      setMenu(false);
      render();
      say('Disconnected here. Your wallet stays connected in the extension.');
    });
  }

  document.addEventListener('click', function (e) {
    if (!menu || menu.getAttribute('data-open') !== 'true') return;
    if (e.target.closest && e.target.closest('.wwrap')) return;
    setMenu(false);
  });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') setMenu(false);
  });

  if (window.ethereum) {
    if (window.ethereum.on) {
      window.ethereum.on('accountsChanged', function (accs) {
        account = (accs && accs[0]) || null;
        if (!account) setMenu(false);
        render();
      });
      window.ethereum.on('chainChanged', function (c) {
        chainId = c;
        render();
      });
    }
    window.ethereum.request({ method: 'eth_accounts' }).then(function (accs) {
      if (!accs || !accs[0]) return null;
      account = accs[0];
      return window.ethereum.request({ method: 'eth_chainId' }).then(function (c) { chainId = c; });
    }).then(function () { render(); }).catch(function () {});
  }

  render();
})();
