/*!
 * mobile-fullscreen.js – "svep uppåt för helskärm" (dependency free)
 *
 * iPhone Safari blocks the Fullscreen API. The only way to collapse the address
 * bar / bottom toolbar is that the user scrolls the page. So on iPhone we
 *   1. make the document taller than the viewport (spacer),
 *   2. cover the game with a translucent overlay ("Svep uppåt för helskärm"),
 *   3. watch the viewport height; when the chrome has collapsed the overlay is
 *      hidden and the game layer is locked with position:fixed to the visible
 *      viewport,
 *   4. if the toolbars come back (height shrinks) the overlay returns at once
 *      and onExitPlayable fires so the game can pause.
 *
 * Where the overlay is NOT used (mode "none" / "fullscreen-api"):
 *   desktop / fine pointer, iPad, iOS standalone (home-screen app), iOS in-app
 *   browsers (WKWebView without "Safari/" in the UA), Android (the real
 *   Fullscreen API is requested on the first tap instead; failure is silent).
 *   If swiping does not grow the viewport (unknown in-app browser, iOS 26 style
 *   floating toolbar, ...) a "Spela ändå" button appears after a timeout.
 *
 * Usage:
 *   MobileFullscreen.init({
 *     layer: '#game-root',                 // element (or selector) holding the whole game UI
 *     onEnterPlayable: function () {},     // viewport is usable (also fired once in non-swipe modes)
 *     onExitPlayable:  function () {}      // toolbars are back / overlay shown -> pause the game
 *   });
 * Also dispatched on window: CustomEvents "mfs:playable" and "mfs:blocked".
 * URL override for testing on a real phone: ?mfs=off | ?mfs=swipe | ?mfs=android
 *
 * Threshold heuristic (nothing is hard-coded per device):
 *   h = max(innerHeight, visualViewport.height * visualViewport.scale), per orientation we keep
 *   lo/hi = smallest/largest h ever seen. ceil = the device's screen height for that orientation
 *   (portrait max(screen.w,screen.h), landscape min(...); screen.* does not swap on iOS).
 *   The page counts as "collapsed/playable" when
 *     (a) we have seen real growth (hi-lo >= max(24, 4% of ceil)) and h >= hi - tol, or
 *     (b) h + safe-area-top + safe-area-bottom >= ceil - max(24, 5% of ceil)
 *         (covers a reload while the toolbars are already collapsed, e.g. landscape).
 *   Once playable we use hysteresis (extra tolerance max(12, 25% of growth)), so tiny
 *   jitter does not flicker but the 40-90 px loss when toolbars return re-triggers.
 *   After an orientation change values are ignored for 500 ms (iOS reports transient sizes)
 *   and the overlay is shown until the new orientation has settled.
 */
(function (root) {
  'use strict';
  if (root.MobileFullscreen) return;

  var T = {
    title: 'Svep uppåt för helskärm',
    hint: 'Dra uppåt på skärmen så fälls adressfältet ihop.',
    play: 'Spela ändå'
  };

  var CSS = [
    'html.mfs-on,html.mfs-on body{overflow-x:hidden!important;overflow-y:auto!important;height:auto!important;min-height:100%;touch-action:pan-y!important;overscroll-behavior:none}',
    'html.mfs-on body{background:#000}',
    '#mfs-spacer{width:1px;pointer-events:none;visibility:hidden}',
    '.mfs-lock{position:fixed!important;left:0;top:0;width:100%;right:auto!important;bottom:auto!important;transform:translate3d(0,0,0);overflow:hidden;touch-action:none;overscroll-behavior:none}',
    '.mfs-lock.mfs-blocked{pointer-events:none}',
    '.mfs-overlay{position:fixed;left:0;top:0;width:100%;z-index:2147483000;display:none;flex-direction:column;align-items:center;justify-content:center;gap:10px;box-sizing:border-box;padding:max(16px,env(safe-area-inset-top)) max(16px,env(safe-area-inset-right)) max(16px,env(safe-area-inset-bottom)) max(16px,env(safe-area-inset-left));',
    'background:linear-gradient(180deg,rgba(5,3,8,.55),rgba(5,3,8,.78));color:#fff;text-align:center;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;touch-action:pan-y;-webkit-user-select:none;user-select:none;-webkit-tap-highlight-color:transparent}',
    '.mfs-overlay.mfs-show{display:flex}',
    '.mfs-hand{width:72px;height:96px;position:relative;flex:none}',
    '.mfs-hand svg{position:absolute;left:0;top:0;width:100%;height:100%;overflow:visible}',
    '.mfs-hand .mfs-finger{animation:mfs-swipe 1.8s ease-in-out infinite}',
    '.mfs-hand .mfs-chev{animation:mfs-fade 1.8s ease-in-out infinite}',
    '.mfs-hand .mfs-chev.b{animation-delay:.2s}',
    '@keyframes mfs-swipe{0%{transform:translateY(34px);opacity:0}15%{opacity:1}70%{transform:translateY(-14px);opacity:1}100%{transform:translateY(-22px);opacity:0}}',
    '@keyframes mfs-fade{0%,100%{opacity:.15}50%{opacity:.9}}',
    '.mfs-title{margin:0;font-size:22px;font-weight:700;letter-spacing:.2px;text-shadow:0 2px 8px rgba(0,0,0,.6)}',
    '.mfs-hint{margin:0;font-size:14px;opacity:.85;max-width:26em}',
    '.mfs-skip{display:none;margin-top:6px;padding:10px 20px;font:600 15px/1 system-ui,-apple-system,"Segoe UI",sans-serif;color:#fff;background:rgba(255,255,255,.14);border:1px solid rgba(255,255,255,.55);border-radius:999px;touch-action:manipulation;cursor:pointer}',
    '.mfs-skip.mfs-show{display:inline-block}',
    '.mfs-skip:focus-visible{outline:3px solid #f2c14e;outline-offset:3px}',
    '@media (orientation:landscape) and (max-height:520px){.mfs-overlay{flex-direction:row;flex-wrap:wrap;gap:6px 18px}.mfs-hand{width:48px;height:64px}.mfs-title{font-size:18px}.mfs-hint{font-size:12px}.mfs-skip{margin:0;padding:8px 16px}}',
    '@media (prefers-reduced-motion:reduce){.mfs-hand .mfs-finger,.mfs-hand .mfs-chev{animation:none!important}.mfs-hand .mfs-chev{opacity:.8}.mfs-hand .mfs-finger{transform:translateY(8px)}}'
  ].join('\n');

  var HAND_SVG =
    '<svg viewBox="0 0 72 96" aria-hidden="true" focusable="false">' +
    '<g fill="none" stroke="#fff" stroke-width="5" stroke-linecap="round" stroke-linejoin="round">' +
    '<path class="mfs-chev a" d="M24 22 L36 10 L48 22"/><path class="mfs-chev b" d="M24 36 L36 24 L48 36" style="opacity:.5"/></g>' +
    '<g class="mfs-finger"><path d="M30 92 C24 84 20 78 18 72 C16 67 21 64 25 68 L30 73 L30 50 C30 45 38 45 38 50 L38 60 L48 62 C54 63 56 68 55 74 L52 92 Z" fill="#fff" fill-opacity=".92" stroke="#1a1020" stroke-width="2" stroke-linejoin="round"/></g>' +
    '</svg>';

  function qs(sel) { return typeof sel === 'string' ? document.querySelector(sel) : sel; }
  function mq(q) { try { return !!(root.matchMedia && root.matchMedia(q).matches); } catch (e) { return false; } }
  function ss(k, v) { try { if (v === undefined) return root.sessionStorage.getItem(k); root.sessionStorage.setItem(k, v); } catch (e) {} return null; }

  /* ---------- environment detection (pure, exported for tests) ---------- */
  function detect(opts) {
    opts = opts || {};
    var ua = opts.ua || navigator.userAgent || '';
    var q = '';
    try { q = (opts.search !== undefined ? opts.search : root.location.search).match(/[?&]mfs=([a-z]+)/); q = q ? q[1] : ''; } catch (e) { q = ''; }
    var touch = (navigator.maxTouchPoints || 0) > 0 || 'ontouchstart' in root;
    var coarse = mq('(pointer: coarse)') || mq('(any-pointer: coarse)');
    var ios = /iPhone|iPod/.test(ua);
    var ipad = /iPad/.test(ua) || (/Macintosh/.test(ua) && (navigator.maxTouchPoints || 0) > 1);
    var android = /Android/.test(ua);
    var standalone = navigator.standalone === true || mq('(display-mode: standalone)') || mq('(display-mode: fullscreen)');
    var inApp = ios && !/Safari\//.test(ua); // iOS Safari/Chrome/Firefox all carry "Safari/"; WKWebView apps do not
    var fsApi = !!(document.fullscreenEnabled || document.webkitFullscreenEnabled);

    var r = function (mode, reason) { return { mode: mode, reason: reason }; };
    if (q === 'off') return r('none', 'override');
    if (q === 'swipe') return r('swipe', 'override');
    if (q === 'android') return r('fullscreen-api', 'override');
    if (standalone) return r('none', 'standalone');
    if (!touch || (!coarse && !ios && !android)) return r('none', 'desktop');
    if (ipad) return r('none', 'ipad');
    if (ios) return inApp ? r('none', 'in-app') : r('swipe', 'ios');
    if (android) return fsApi ? r('fullscreen-api', 'android') : r('none', 'android-no-fs');
    return r('none', 'other');
  }

  function init(opts) {
    opts = opts || {};
    var layer = qs(opts.layer);
    var env = detect(opts);
    var api = {
      mode: env.mode, reason: env.reason, playable: true, dismissed: false,
      refresh: function () {}, dismiss: function () {}, destroy: function () {}, requestFullscreen: function () {}
    };
    var cbIn = opts.onEnterPlayable || function () {};
    var cbOut = opts.onExitPlayable || function () {};
    var fired = false;
    function emit(playable) {
      if (api.playable === playable && fired) return;
      api.playable = playable; fired = true;
      try { (playable ? cbIn : cbOut)(api); } catch (e) { if (root.console) console.error(e); }
      try { root.dispatchEvent(new CustomEvent(playable ? 'mfs:playable' : 'mfs:blocked', { detail: api })); } catch (e) {}
    }

    /* ---------- Android: real Fullscreen API on the first tap ---------- */
    if (env.mode === 'fullscreen-api') {
      var fsDone = false;
      var reqFs = function () {
        if (fsDone) return; fsDone = true;
        var el = document.documentElement;
        var rq = el.requestFullscreen || el.webkitRequestFullscreen;
        if (!rq || document.fullscreenElement || document.webkitFullscreenElement) return;
        try {
          var p = rq.call(el, { navigationUI: 'hide' });
          if (p && p.catch) p.catch(function () {});
        } catch (e) { /* graceful fallback: just play */ }
      };
      var evs = ['pointerup', 'touchend', 'click'];
      var onGesture = function () { evs.forEach(function (n) { document.removeEventListener(n, onGesture, true); }); reqFs(); };
      evs.forEach(function (n) { document.addEventListener(n, onGesture, true); });
      api.requestFullscreen = reqFs;
      api.destroy = function () { evs.forEach(function (n) { document.removeEventListener(n, onGesture, true); }); };
      emit(true);
      return api;
    }
    if (env.mode !== 'swipe' || !layer) { emit(true); return api; }

    /* ---------- iPhone: swipe-up pattern ---------- */
    var html = document.documentElement, body = document.body;
    var style = document.createElement('style'); style.id = 'mfs-style'; style.textContent = CSS;
    (document.head || html).appendChild(style);

    var spacer = document.createElement('div'); spacer.id = 'mfs-spacer'; spacer.setAttribute('aria-hidden', 'true');
    body.appendChild(spacer);

    var ov = document.createElement('div');
    ov.className = 'mfs-overlay'; ov.setAttribute('role', 'dialog'); ov.setAttribute('aria-label', 'Helskärm');
    ov.innerHTML = '<div class="mfs-hand">' + HAND_SVG + '</div>' +
      '<p class="mfs-title" aria-live="polite">' + T.title + '</p><p class="mfs-hint">' + T.hint + '</p>' +
      '<button type="button" class="mfs-skip">' + T.play + '</button>';
    body.appendChild(ov);
    var skip = ov.querySelector('.mfs-skip');

    /* safe-area probe */
    var probe = document.createElement('div');
    probe.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;visibility:hidden;pointer-events:none;padding:env(safe-area-inset-top) 0 env(safe-area-inset-bottom) 0';
    body.appendChild(probe);
    function insetsV() { var cs = root.getComputedStyle(probe); return (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0); }

    var vv = root.visualViewport;
    function viewH() {
      var h = root.innerHeight;
      if (vv && vv.height) h = Math.max(h, Math.round(vv.height * (vv.scale || 1)));
      return h;
    }
    function isLand() { return mq('(orientation: landscape)') || root.innerWidth > root.innerHeight; }
    function ceilH(land) {
      var a = screen.width || 0, b = screen.height || 0;
      return land ? Math.min(a, b) : Math.max(a, b);
    }

    var seen = { p: null, l: null };
    try { var sv = JSON.parse(ss('mfs-seen') || 'null'); if (sv && sv.p !== undefined) seen = sv; } catch (e) {}
    var settleUntil = 0, lastLand = isLand(), dismissed = false, playable = false, ovShownAt = 0, noGrowth = false;
    var timers = [];

    function evaluate(h, land, wasPlayable) {
      var key = land ? 'l' : 'p', c = ceilH(land) || h;
      var rec = seen[key];
      if (!rec) rec = seen[key] = { lo: h, hi: h };
      if (h <= c + 2 && Date.now() >= settleUntil) {   // ignore bogus/transient values
        if (h < rec.lo) rec.lo = h;
        if (h > rec.hi) rec.hi = h;
        ss('mfs-seen', JSON.stringify(seen));
      }
      var growth = rec.hi - rec.lo;
      var hyst = wasPlayable ? Math.max(12, growth * 0.25) : 0;
      var tol = Math.max(4, c * 0.02) + hyst;
      var sawGrowth = growth >= Math.max(24, c * 0.04);
      var a = sawGrowth && h >= rec.hi - tol;
      var b = h + insetsV() >= c - Math.max(24, c * 0.05) - hyst;
      return a || b;
    }

    function layout() {
      var h = viewH();
      var lh = Math.round(h) + 'px';
      layer.style.height = lh;
      ov.style.height = lh;
      var sh = Math.max(Math.round(h * 1.6), h + 320);
      spacer.style.height = sh + 'px';
    }

    function show(on) {
      ov.classList.toggle('mfs-show', on);
      layer.classList.toggle('mfs-blocked', on);
      if (on) { ovShownAt = Date.now(); scheduleSkip(); }
      else { skip.classList.remove('mfs-show'); }
    }
    function scheduleSkip() {
      clearTimeout(timers.skip);
      timers.skip = setTimeout(function () { if (ov.classList.contains('mfs-show') && !playable) skip.classList.add('mfs-show'); }, opts.fallbackAfterMs || 7000);
    }

    function update() {
      if (dismissed) return;
      var land = isLand();
      if (land !== lastLand) { lastLand = land; settleUntil = Date.now() + 500; setTimeout(update, 550); }
      layout();
      var ok = Date.now() < settleUntil ? false : evaluate(viewH(), land, playable);
      if (ok === playable && fired) return;
      playable = ok;
      show(!ok);
      if (ok) { noGrowth = false; }
      emit(ok);
    }

    layer.classList.add('mfs-lock');
    html.classList.add('mfs-on');
    layout();

    /* prevent game touches from scrolling the page while playing (overlay is a sibling, so it still scrolls) */
    function stopMove(e) { if (playable && e.cancelable) e.preventDefault(); }
    layer.addEventListener('touchmove', stopMove, { passive: false });

    /* "no growth after swipe" detection -> show the fallback button early */
    var ty0 = null;
    function ts(e) { ty0 = e.touches[0].clientY; }
    function te(e) {
      if (ty0 === null || playable) return;
      var dy = ty0 - (e.changedTouches[0] ? e.changedTouches[0].clientY : ty0); ty0 = null;
      if (dy > 40) setTimeout(function () { if (!playable && !dismissed) { noGrowth = true; skip.classList.add('mfs-show'); } }, 1300);
    }
    ov.addEventListener('touchstart', ts, { passive: true });
    ov.addEventListener('touchend', te, { passive: true });

    function dismiss() {
      if (dismissed) return;
      dismissed = true; api.dismissed = true; playable = true;
      show(false);
      layer.classList.remove('mfs-lock', 'mfs-blocked'); layer.style.height = '';
      html.classList.remove('mfs-on');
      spacer.style.height = '0px';
      root.scrollTo(0, 0);
      emit(true);
    }
    skip.addEventListener('click', dismiss);
    /* the game's window-level key handlers call preventDefault on Enter/Space: keep them away from the overlay */
    ['keydown', 'keyup'].forEach(function (n) { ov.addEventListener(n, function (e) { e.stopPropagation(); }); });

    var evsW = ['resize', 'scroll', 'orientationchange', 'pageshow'];
    evsW.forEach(function (n) { root.addEventListener(n, update, { passive: true }); });
    if (vv) { vv.addEventListener('resize', update); vv.addEventListener('scroll', update); }
    timers.poll = setInterval(function () { if (!document.hidden) update(); }, 250); // iOS sometimes omits resize while the toolbar animates

    api.refresh = update;
    api.dismiss = dismiss;
    api.destroy = function () {
      clearInterval(timers.poll); clearTimeout(timers.skip);
      evsW.forEach(function (n) { root.removeEventListener(n, update); });
      if (vv) { vv.removeEventListener('resize', update); vv.removeEventListener('scroll', update); }
      layer.removeEventListener('touchmove', stopMove);
      layer.classList.remove('mfs-lock', 'mfs-blocked'); layer.style.height = '';
      html.classList.remove('mfs-on');
      [spacer, ov, probe, style].forEach(function (n) { if (n.parentNode) n.parentNode.removeChild(n); });
    };
    api.state = function () { return { playable: playable, seen: seen, h: viewH(), noGrowth: noGrowth }; };

    update();
    return api;
  }

  root.MobileFullscreen = { init: init, detect: detect };
})(window);
