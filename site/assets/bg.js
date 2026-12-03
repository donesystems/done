/* DONE · fondo de grilla animada.
   Canvas fijo detrás del contenido: líneas que derivan lento y se curvan cerca
   del puntero, nodos que se encienden, un halo cálido que sigue al mouse y
   ondas al hacer clic. Sin dependencias, se pausa con la pestaña oculta. */
(function () {
  'use strict';

  var reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var cv = document.getElementById('bg');
  if (!cv) {
    cv = document.createElement('canvas');
    cv.id = 'bg';
    document.body.insertBefore(cv, document.body.firstChild);
  }
  cv.setAttribute('aria-hidden', 'true');
  var s = cv.style;
  s.position = 'fixed';
  s.inset = '0';
  s.width = '100%';
  s.height = '100%';
  s.zIndex = '0';
  s.pointerEvents = 'none';
  s.display = 'block';

  var content = document.querySelectorAll('main, footer');
  for (var i = 0; i < content.length; i++) {
    content[i].style.position = 'relative';
    content[i].style.zIndex = '1';
  }

  var ctx = cv.getContext('2d');
  if (!ctx) return;

  var W = 0, H = 0, DPR = 1, raf = 0;
  var STEP = 46;
  var ptr = { x: -9999, y: -9999, on: false };
  var ripples = [];

  function resize() {
    DPR = Math.min(window.devicePixelRatio || 1, 2);
    W = window.innerWidth;
    H = window.innerHeight;
    cv.width = Math.round(W * DPR);
    cv.height = Math.round(H * DPR);
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    if (reduce) draw(0);
  }

  function warp(x, y) {
    if (!ptr.on) return null;
    var dx = x - ptr.x, dy = y - ptr.y;
    var d2 = dx * dx + dy * dy;
    var R = 190;
    if (d2 > R * R) return null;
    var d = Math.sqrt(d2) || 1;
    var f = 1 - d / R;
    var push = f * f * 13;
    return [dx / d * push, dy / d * push];
  }

  function stroke(points) {
    ctx.beginPath();
    for (var i = 0; i < points.length; i++) {
      if (i === 0) ctx.moveTo(points[i][0], points[i][1]);
      else ctx.lineTo(points[i][0], points[i][1]);
    }
    ctx.stroke();
  }

  function addRipple(x, y) {
    if (reduce) return;
    ripples.push({ x: x, y: y, r: 4, a: 0.55 });
  }

  function draw(now) {
    ctx.clearRect(0, 0, W, H);

    var drift = reduce ? 0 : (now * 0.0055) % STEP;
    var R = 175;

    /* líneas verticales */
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(232,226,211,0.05)';
    for (var x = -STEP + drift; x < W + STEP; x += STEP) {
      var pts = [];
      for (var y = -20; y <= H + 20; y += 34) {
        var w = warp(x, y);
        pts.push(w ? [x + w[0], y + w[1]] : [x, y]);
      }
      stroke(pts);
    }

    /* líneas horizontales */
    for (var y2 = -STEP + drift; y2 < H + STEP; y2 += STEP) {
      var pts2 = [];
      for (var x2 = -20; x2 <= W + 20; x2 += 34) {
        var w2 = warp(x2, y2);
        pts2.push(w2 ? [x2 + w2[0], y2 + w2[1]] : [x2, y2]);
      }
      stroke(pts2);
    }

    /* nodos encendidos cerca del cursor */
    if (ptr.on && reduce === false) {
      var x0 = Math.floor((ptr.x - R) / STEP) * STEP;
      var y0 = Math.floor((ptr.y - R) / STEP) * STEP;
      for (var ix = x0; ix <= ptr.x + R; ix += STEP) {
        for (var iy = y0; iy <= ptr.y + R; iy += STEP) {
          var dx = ix - ptr.x, dy = iy - ptr.y;
          var d = Math.sqrt(dx * dx + dy * dy);
          if (d > R) continue;
          var f = 1 - d / R;
          var w3 = warp(ix, iy);
          var px = ix + (w3 ? w3[0] : 0), py = iy + (w3 ? w3[1] : 0);
          ctx.beginPath();
          ctx.fillStyle = 'rgba(224,160,60,' + (f * f * 0.5).toFixed(3) + ')';
          ctx.arc(px, py, 0.9 + f * 1.4, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }

    /* halo cálido */
    if (ptr.on && reduce === false) {
      var g = ctx.createRadialGradient(ptr.x, ptr.y, 0, ptr.x, ptr.y, 230);
      g.addColorStop(0, 'rgba(224,160,60,0.085)');
      g.addColorStop(0.45, 'rgba(224,160,60,0.045)');
      g.addColorStop(1, 'rgba(224,160,60,0)');
      ctx.fillStyle = g;
      ctx.fillRect(ptr.x - 230, ptr.y - 230, 460, 460);
    }

    /* ondas */
    for (var r = ripples.length - 1; r >= 0; r--) {
      var rp = ripples[r];
      rp.r += 3.4;
      rp.a *= 0.965;
      if (rp.a < 0.02) { ripples.splice(r, 1); continue; }
      ctx.beginPath();
      ctx.strokeStyle = 'rgba(224,160,60,' + rp.a.toFixed(3) + ')';
      ctx.lineWidth = 1.2;
      ctx.arc(rp.x, rp.y, rp.r, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  function loop(now) {
    draw(now);
    raf = requestAnimationFrame(loop);
  }

  function start() {
    if (reduce) { draw(0); return; }
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(loop);
  }

  window.addEventListener('resize', function () {
    resize();
    start();
  }, { passive: true });

  document.addEventListener('visibilitychange', function () {
    if (document.hidden) cancelAnimationFrame(raf);
    else start();
  });

  window.addEventListener('mousemove', function (e) {
    ptr.x = e.clientX;
    ptr.y = e.clientY;
    ptr.on = true;
  }, { passive: true });

  document.addEventListener('mouseleave', function () { ptr.on = false; });

  window.addEventListener('touchstart', function (e) {
    var t = e.touches[0];
    if (!t) return;
    ptr.x = t.clientX;
    ptr.y = t.clientY;
    ptr.on = true;
    addRipple(t.clientX, t.clientY);
  }, { passive: true });

  window.addEventListener('touchmove', function (e) {
    var t = e.touches[0];
    if (!t) return;
    ptr.x = t.clientX;
    ptr.y = t.clientY;
  }, { passive: true });

  document.addEventListener('click', function (e) {
    if (e.target.closest && e.target.closest('a, button, input, textarea, select, summary, label')) return;
    addRipple(e.clientX, e.clientY);
  });

  resize();
  start();
})();

