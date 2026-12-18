/*!
 * mobile-fullscreen.js – "svep uppåt för helskärm" (dependency free)
 *
 * iPhone Safari blocks the Fullscreen API. The only way to collapse the address
 * bar / bottom toolbar is that the user scrolls the page. So on iPhone we
 *   1. make the document taller than the viewport (absolutely positioned spacer,
 *      does not touch the layout of body/flex/padding),
 *   2. cover the game with a translucent overlay ("Svep uppåt för helskärm"),
 *   3. watch the viewport height; when the chrome has collapsed the overlay is
 *      hidden and the game layer is locked with position:fixed to the visible
 *      viewport,
 *   4. if the toolbars come back (height shrinks) the overlay returns at once
 *      and onExitPlayable fires so the game can pause.
 *
 * Modes (see detect()):
 *   swipe          real iPhone Safari (UA has Version/N) + CriOS / FxiOS / EdgiOS / OPiOS.
 *   fullscreen-api Android: Fullscreen API on the next tap (re-armed if the user exits fullscreen).
 *   none           desktop, iPad, iOS standalone, iOS in-app browsers (Instagram, FB, GSA/Google app,
 *                  Snapchat, TikTok, LinkedIn, Line, WeChat, Twitter, Pinterest ... and WKWebViews
 *                  without "Safari/"). Callbacks still fire once (playable).
 *
 * Usage:
 *   MobileFullscreen.init({
 *     layer: '#game-root',                 // element (or selector) holding the whole game UI
 *     onEnterPlayable: function () {},     // viewport is usable (also fired once in non-swipe modes)
 *     onExitPlayable:  function () {},     // toolbars are back / overlay shown -> pause the game
 *     suppressInPortrait: true,            // no overlay while portraitTest() is true (default: true)
 *     portraitTest: function () {}         // default: innerHeight > innerWidth*1.05 (hastskojakten's
 *                                          //   "VÄND TELEFONEN" rule); pass your own for other games
 *   });
 * Also dispatched on window: CustomEvents "mfs:playable" and "mfs:blocked".
 * URL overrides (real phone): ?mfs=off | ?mfs=swipe | ?mfs=android | ?mfs=debug (HUD with the numbers,
 *   natural detection; add &mfsdebug=1 to combine with ?mfs=swipe).
 *
 * ADOPTING IT IN ANOTHER GAME (e.g. Turbogalopp)
 *   - <script src=".../mobile-fullscreen.js"> then MobileFullscreen.init({layer:'#root', ...}) after <body> exists.
 *   - layer = one element that contains the whole game UI and is a direct child of <body>. While active it
 *     gets class .mfs-lock (position:fixed; left/top 0; width 100%; height = visible viewport) and, while
 *     the overlay blocks, `inert` + aria-hidden. Its own CSS height is overridden, so any layout that is
 *     sized from the layer (not from the body) keeps working.
 *   - The module only touches overflow/overscroll/touch-action on <html> and <body> (class .mfs-on);
 *     it never sets body height. The tall spacer is position:absolute, so flex/padded/grid bodies are
 *     not changed. The page must not set `overflow:hidden !important` on html/body (a plain
 *     `overflow:hidden` is overridden while active). Elements outside the layer (headers, footers) are
 *     scrolled away under the fixed layer, so keep them inside the layer if they must stay visible.
 *   - Pass suppressInPortrait:false if the game is meant to be played in portrait.
 *   - Game input must live inside the layer; touchmove inside it is preventDefault-ed while playable.
 *
 * Threshold heuristic (nothing is hard-coded per device):
 *   h = max(innerHeight, visualViewport.height * visualViewport.scale). Per orientation we keep
 *   lo/hi = smallest/largest h seen. A new extreme only counts after the SAME value was read on two
 *   consecutive reads >=150 ms apart (transient bogus values are ignored). Values are kept in
 *   sessionStorage for 10 minutes, written only when they change.
 *   ceil = screen height for the orientation (portrait max(w,h), landscape min(w,h)).
 *   growth = hi-lo is "real" when >= max(24, 4% ceil) in portrait, >= max(14, 2.5% ceil) in landscape.
 *   Playable when
 *     (a) real growth is known and h >= hi - tol, or
 *     (b) no growth known yet (cold load with the toolbars already collapsed) and
 *         h + safe-area-top + safe-area-bottom >= ceil - margin  (margin portrait max(24, 5%),
 *         landscape max(12, 3%)).
 *   Hysteresis once playable (bounded by 30% of the growth so lo can never count as playable).
 *   After an orientation change values are ignored for 500 ms.
 *   "Spela ändå" is remembered for the session (sessionStorage mfs-play). A swipe without growth is
 *   remembered too (mfs-ng) so the button shows at once next time.
 */
(function (root) {
  'use strict';
  if (root.MobileFullscreen) return;

  var T = {
    title: 'Svep uppåt för helskärm',
    hint: 'Dra uppåt på skärmen så fälls adressfältet ihop.',
    play: 'Spela ändå',
    ok: 'Helskärm aktiv'
  };
  var SEEN_TTL = 10 * 60 * 1000;

  var CSS = [
    'html.mfs-on,html.mfs-on body{overflow-x:hidden!important;overflow-y:auto!important;touch-action:pan-y!important;overscroll-behavior:none}',
    'html.mfs-on body{background:#000}',
    '#mfs-spacer{position:absolute;left:0;top:0;width:1px;pointer-events:none;visibility:hidden}',
    '.mfs-lock{position:fixed!important;left:0;top:0;width:100%;height:100vh;height:100dvh;right:auto!important;bottom:auto!important;transform:translate3d(0,0,0);overflow:hidden;touch-action:none;overscroll-behavior:none}',
    '.mfs-lock.mfs-blocked{pointer-events:none}',
    '.mfs-overlay{position:fixed;left:0;top:0;width:100%;height:100vh;height:100dvh;z-index:2147483000;display:none;flex-direction:column;align-items:center;justify-content:center;gap:10px;box-sizing:border-box;padding:max(16px,env(safe-area-inset-top)) max(16px,env(safe-area-inset-right)) max(16px,env(safe-area-inset-bottom)) max(16px,env(safe-area-inset-left));',
    'background:linear-gradient(180deg,rgba(5,3,8,.55),rgba(5,3,8,.78));color:#fff;text-align:center;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;touch-action:pan-y;-webkit-user-select:none;user-select:none;-webkit-tap-highlight-color:transparent}',
    '.mfs-overlay:focus{outline:none}',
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
    '.mfs-sr{position:fixed;left:0;top:0;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);clip-path:inset(50%);white-space:nowrap;pointer-events:none}',
    '#mfs-hud{position:fixed;left:4px;top:4px;z-index:2147483647;pointer-events:none;margin:0;padding:4px 6px;background:rgba(0,0,0,.78);color:#7CFC9A;font:10px/1.35 ui-monospace,Menlo,monospace;white-space:pre;border-radius:4px;max-width:96vw}',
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
  function ssGet(k) { try { return root.sessionStorage.getItem(k); } catch (e) { return null; } }
  function ssSet(k, v) { try { root.sessionStorage.setItem(k, v); } catch (e) {} }
  function search(opts) { try { return opts.search !== undefined ? opts.search : root.location.search; } catch (e) { return ''; } }

  /* ---------- environment detection (pure, exported for tests) ---------- */
  var IN_APP = /FBAN|FBAV|FB_IAB|FBIOS|Instagram|Line\/|MicroMessenger|LinkedInApp|Twitter|Pinterest|GSA\/|Snapchat|musical_ly|TikTok|Bytedance|Telegram|WhatsApp|Discord|Messenger|Slack/i;
  var IOS_BROWSER = /CriOS|FxiOS|EdgiOS|OPiOS|DuckDuckGo/;
  function detect(opts) {
    opts = opts || {};
    var ua = opts.ua || navigator.userAgent || '';
    var m = search(opts).match(/[?&]mfs=([a-z]+)/), q = m ? m[1] : '';
    var touch = (navigator.maxTouchPoints || 0) > 0 || 'ontouchstart' in root;
    var coarse = mq('(pointer: coarse)') || mq('(any-pointer: coarse)');
    var ios = /iPhone|iPod/.test(ua);
    var ipad = /iPad/.test(ua) || (/Macintosh/.test(ua) && (navigator.maxTouchPoints || 0) > 1);
    var android = /Android/.test(ua);
    var standalone = navigator.standalone === true || mq('(display-mode: standalone)') || mq('(display-mode: fullscreen)');
    /* real Safari has "Version/N ... Safari/"; Chrome/Firefox/Edge/Opera iOS have their own token + Safari/.
       Everything else on iPhone (WKWebView apps, Google app, Snapchat, TikTok ...) is an in-app browser. */
    var safariLike = !IN_APP.test(ua) && /Safari\//.test(ua) && (/Version\/\d/.test(ua) || IOS_BROWSER.test(ua));
    var fsApi = !!(document.fullscreenEnabled || document.webkitFullscreenEnabled);

    var r = function (mode, reason) { return { mode: mode, reason: reason }; };
    if (q === 'off') return r('none', 'override');
    if (q === 'swipe') return r('swipe', 'override');
    if (q === 'android') return r('fullscreen-api', 'override');
    if (standalone) return r('none', 'standalone');
    if (!touch || (!coarse && !ios && !android)) return r('none', 'desktop');
    if (ipad) return r('none', 'ipad');
    if (ios) return safariLike ? r('swipe', 'ios') : r('none', 'in-app');
    if (android) return fsApi ? r('fullscreen-api', 'android') : r('none', 'android-no-fs');
    return r('none', 'other');
  }

  function init(opts) {
    opts = opts || {};
    var layer = qs(opts.layer);
    var env = detect(opts);
    var debug = /[?&]mfs=debug\b/.test(search(opts)) || /[?&]mfsdebug=1\b/.test(search(opts));
    var api = {
      mode: env.mode, reason: env.reason, playable: true, dismissed: false,
      refresh: function () {}, dismiss: function () {}, destroy: function () {}, requestFullscreen: function () {},
      state: function () { return { playable: api.playable }; }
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

    /* ---------- debug HUD (?mfs=debug) ---------- */
    var hud = null, hudTimer = null, hudInfo = function () { return {}; };
    function hudDraw() {
      if (!hud) return;
      var v = root.visualViewport, i = hudInfo(), f = function (x) { return x == null ? '-' : x; };
      hud.textContent =
        'mfs ' + api.mode + ' (' + api.reason + ')  ' + f(i.state) + '\n' +
        'innerH ' + root.innerHeight + '  innerW ' + root.innerWidth + '  vvH ' + (v ? Math.round(v.height * 100) / 100 : '-') + ' x' + (v ? v.scale : '-') + '\n' +
        'screen ' + (screen.width || 0) + 'x' + (screen.height || 0) + '  ' + (i.land == null ? '-' : (i.land ? 'landscape' : 'portrait')) + '\n' +
        'lo ' + f(i.lo) + '  hi ' + f(i.hi) + '  ceil ' + f(i.ceil) + '  h ' + f(i.h) + '\n' +
        'growth ' + f(i.growth) + (i.sawGrowth ? ' (real)' : '') + '  ruleA ' + f(i.a) + ' ruleB ' + f(i.b);
    }
    function hudStart() {
      if (!debug) return;
      hud = document.createElement('pre'); hud.id = 'mfs-hud'; hud.setAttribute('aria-hidden', 'true');
      var st = document.createElement('style'); st.id = 'mfs-hud-style'; st.textContent = CSS;
      if (!document.getElementById('mfs-style')) (document.head || document.documentElement).appendChild(st);
      document.body.appendChild(hud);
      hudTimer = setInterval(hudDraw, 300); hudDraw();
    }
    function hudStop() { clearInterval(hudTimer); if (hud && hud.parentNode) hud.parentNode.removeChild(hud); hud = null; }

    /* ---------- Android: real Fullscreen API on the next tap ---------- */
    if (env.mode === 'fullscreen-api') {
      var evs = ['pointerup', 'touchend', 'click'], armed = false;
      var arm = function () { if (armed) return; armed = true; evs.forEach(function (n) { document.addEventListener(n, onGesture, true); }); };
      var disarm = function () { armed = false; evs.forEach(function (n) { document.removeEventListener(n, onGesture, true); }); };
      var reqFs = function () {
        var el = document.documentElement;
        var rq = el.requestFullscreen || el.webkitRequestFullscreen;
        if (!rq || document.fullscreenElement || document.webkitFullscreenElement) return;
        try {
          var p = rq.call(el, { navigationUI: 'hide' });
          if (p && p.catch) p.catch(function () {});
        } catch (e) { /* graceful fallback: just play */ }
      };
      var onGesture = function () { disarm(); reqFs(); };
      /* user left fullscreen (back gesture / swipe down) -> allow re-requesting on the next tap */
      var onFsChange = function () { if (!(document.fullscreenElement || document.webkitFullscreenElement)) arm(); };
      document.addEventListener('fullscreenchange', onFsChange);
      document.addEventListener('webkitfullscreenchange', onFsChange);
      arm();
      api.requestFullscreen = reqFs;
      api.destroy = function () {
        disarm(); hudStop();
        document.removeEventListener('fullscreenchange', onFsChange);
        document.removeEventListener('webkitfullscreenchange', onFsChange);
      };
      hudStart();
      emit(true);
      return api;
    }
    if (env.mode !== 'swipe' || !layer) { api.destroy = hudStop; hudStart(); emit(true); return api; }

    /* the player already chose "Spela ändå" in this session */
    if (ssGet('mfs-play') === '1') { api.mode = 'none'; api.reason = 'skipped'; api.destroy = hudStop; hudStart(); emit(true); return api; }

    /* ---------- iPhone: swipe-up pattern ---------- */
    var html = document.documentElement, body = document.body;
    var style = document.createElement('style'); style.id = 'mfs-style'; style.textContent = CSS;
    (document.head || html).appendChild(style);

    var spacer = document.createElement('div'); spacer.id = 'mfs-spacer'; spacer.setAttribute('aria-hidden', 'true');
    body.appendChild(spacer);

    var ov = document.createElement('div');
    ov.className = 'mfs-overlay'; ov.setAttribute('role', 'dialog'); ov.setAttribute('aria-modal', 'true');
    ov.setAttribute('aria-labelledby', 'mfs-title'); ov.setAttribute('aria-describedby', 'mfs-hint'); ov.tabIndex = -1;
    ov.innerHTML = '<div class="mfs-hand" aria-hidden="true">' + HAND_SVG + '</div>' +
      '<p class="mfs-title" id="mfs-title">' + T.title + '</p><p class="mfs-hint" id="mfs-hint">' + T.hint + '</p>' +
      '<button type="button" class="mfs-skip">' + T.play + '</button>';
    body.appendChild(ov);
    var skip = ov.querySelector('.mfs-skip');

    /* one polite status announcement per state change */
    var live = document.createElement('div'); live.className = 'mfs-sr'; live.setAttribute('role', 'status'); live.setAttribute('aria-live', 'polite');
    body.appendChild(live);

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
    var suppress = opts.suppressInPortrait !== false;
    var portraitTest = opts.portraitTest || function () { return root.innerHeight > root.innerWidth * 1.05; };
    function ceilH(land) {
      var a = screen.width || 0, b = screen.height || 0;
      return land ? Math.min(a, b) : Math.max(a, b);
    }

    /* lo/hi per orientation; expires after 10 minutes; written only on change */
    var seen = { p: null, l: null }, lastSaved = '';
    try {
      var sv = JSON.parse(ssGet('mfs-seen') || 'null');
      if (sv && sv.s && Date.now() - sv.t < SEEN_TTL) {
        ['p', 'l'].forEach(function (k) {
          var r = sv.s[k];
          if (r && isFinite(r.lo) && isFinite(r.hi) && r.lo <= r.hi) seen[k] = { lo: r.lo, hi: r.hi };
        });
        lastSaved = JSON.stringify(seen);
      }
    } catch (e) {}
    function persist() {
      var j = JSON.stringify(seen);
      if (j !== lastSaved) { lastSaved = j; ssSet('mfs-seen', JSON.stringify({ t: Date.now(), s: seen })); }
    }

    var settleUntil = 0, lastLand = isLand(), dismissed = false, playable = false, noGrowth = ssGet('mfs-ng') === '1';
    var pend = {}, timers = {}, info = { state: 'init' }, prevFocus = null, shown = false;

    function evaluate(h, land, wasPlayable) {
      var key = land ? 'l' : 'p', c = ceilH(land) || h, now = Date.now();
      /* a new extreme only counts after the same value was read twice in a row (>=150 ms apart) */
      if (h <= c + 2 && now >= settleUntil) {
        if (pend.key !== key || pend.v !== h) pend = { key: key, v: h, n: 1, t: now };
        else pend.n++;
        if (pend.n >= 2 && now - pend.t >= 150) {
          var r = seen[key];
          if (!r) seen[key] = { lo: h, hi: h };
          else { if (h < r.lo) r.lo = h; if (h > r.hi) r.hi = h; }
          persist();
        }
      } else pend = {};
      var rec = seen[key], growth = rec ? rec.hi - rec.lo : 0;
      var minGrowth = land ? Math.max(14, c * 0.025) : Math.max(24, c * 0.04);
      var sawGrowth = growth >= minGrowth;
      var a = false, b = false;
      if (sawGrowth) {
        var tol = Math.min(Math.max(4, c * 0.02), growth * 0.3);
        var hyst = wasPlayable ? Math.min(Math.max(6, growth * 0.25), growth * 0.3) : 0;
        a = h >= rec.hi - tol - hyst;
      } else {
        /* no real growth known (cold load with toolbars already collapsed, or first reads) */
        var margin = land ? Math.max(12, c * 0.03) : Math.max(24, c * 0.05);
        b = h + insetsV() >= c - margin - (wasPlayable ? 8 : 0);
      }
      info = { state: '', land: land, lo: rec ? rec.lo : null, hi: rec ? rec.hi : null, ceil: c, h: h, growth: growth, sawGrowth: sawGrowth, a: a, b: b };
      return a || b;
    }

    function layout() {
      var h = viewH();
      var lh = Math.round(h) + 'px';
      layer.style.height = lh;   /* CSS fallback is 100dvh; this px value overrides it */
      ov.style.height = lh;
      var sh = Math.max(Math.round(h * 1.6), h + 320);
      spacer.style.height = sh + 'px';
    }

    function setBlocked(on) {
      layer.classList.toggle('mfs-blocked', on);
      if (on) { layer.setAttribute('inert', ''); layer.setAttribute('aria-hidden', 'true'); try { layer.inert = true; } catch (e) {} }
      else { layer.removeAttribute('inert'); layer.removeAttribute('aria-hidden'); try { layer.inert = false; } catch (e) {} }
    }
    function show(on) {
      if (on === shown) return;
      shown = on;
      ov.classList.toggle('mfs-show', on);
      setBlocked(on);
      if (on) {
        var ae = document.activeElement;
        prevFocus = ae && ae !== document.body && !ov.contains(ae) ? ae : null;
        scheduleSkip();
        try { (skip.classList.contains('mfs-show') ? skip : ov).focus({ preventScroll: true }); } catch (e) {}
      } else {
        clearTimeout(timers.skip);
        skip.classList.remove('mfs-show');
        var pf = prevFocus; prevFocus = null;
        try { if (pf && document.contains(pf)) pf.focus({ preventScroll: true }); else if (ov.contains(document.activeElement)) document.activeElement.blur(); } catch (e) {}
      }
    }
    function showSkip() { skip.classList.add('mfs-show'); }
    function scheduleSkip() {
      clearTimeout(timers.skip);
      if (noGrowth) { showSkip(); return; }
      timers.skip = setTimeout(function () { if (shown && !playable) showSkip(); }, opts.fallbackAfterMs || 7000);
    }
    function announce(msg) { live.textContent = ''; setTimeout(function () { live.textContent = msg; }, 30); }

    function update() {
      if (dismissed) return;
      var land = isLand();
      if (land !== lastLand) { lastLand = land; settleUntil = Date.now() + 500; clearTimeout(timers.settle); timers.settle = setTimeout(update, 550); }
      layout();
      var state, ok;
      if (suppress && portraitTest()) { ok = true; state = 'portrait (no overlay)'; info = { state: state, land: land, ceil: ceilH(land), h: viewH() }; pend = {}; }
      else if (Date.now() < settleUntil) { ok = false; state = 'settling'; }
      else { ok = evaluate(viewH(), land, playable); state = ok ? 'playable' : 'blocked'; }
      if (info) info.state = state;
      if (ok === playable && fired) return;
      playable = ok;
      show(!ok);
      if (ok) { noGrowth = false; }
      announce(ok ? T.ok : T.title);
      emit(ok);
    }

    layer.classList.add('mfs-lock');
    html.classList.add('mfs-on');
    layout();

    /* keep game touches from scrolling the page (and toggling the toolbars) while playing; overlay is a sibling so it still scrolls */
    function stopMove(e) { if (playable && e.cancelable) e.preventDefault(); }
    layer.addEventListener('touchmove', stopMove, { passive: false });

    /* "no growth after swipe" detection -> show the fallback button early, and remember it */
    var ty0 = null;
    function ts(e) { ty0 = e.touches[0].clientY; }
    function te(e) {
      if (ty0 === null || playable) return;
      var dy = ty0 - (e.changedTouches[0] ? e.changedTouches[0].clientY : ty0); ty0 = null;
      if (dy > 40) setTimeout(function () { if (!playable && !dismissed) { noGrowth = true; ssSet('mfs-ng', '1'); showSkip(); } }, 1300);
    }
    ov.addEventListener('touchstart', ts, { passive: true });
    ov.addEventListener('touchend', te, { passive: true });

    var evsW = ['resize', 'scroll', 'orientationchange', 'pageshow'];
    function onVis() { if (document.hidden) stopPoll(); else { startPoll(); update(); } }
    function startPoll() { if (!timers.poll && !document.hidden) timers.poll = setInterval(update, 250); } /* iOS sometimes omits resize while the toolbar animates */
    function stopPoll() { clearInterval(timers.poll); timers.poll = 0; }
    function unwire() {
      stopPoll(); clearTimeout(timers.skip); clearTimeout(timers.settle);
      document.removeEventListener('visibilitychange', onVis);
      evsW.forEach(function (n) { root.removeEventListener(n, update); });
      if (vv) { vv.removeEventListener('resize', update); vv.removeEventListener('scroll', update); }
      layer.removeEventListener('touchmove', stopMove);
    }

    function dismiss(remember) {
      if (dismissed) return;
      dismissed = true; api.dismissed = true; playable = true;
      unwire();
      show(false);
      setBlocked(false);
      layer.classList.remove('mfs-lock', 'mfs-blocked'); layer.style.height = '';
      html.classList.remove('mfs-on');
      spacer.style.height = '0px';
      root.scrollTo(0, 0);
      info = { state: 'dismissed' };
      announce(T.ok);
      emit(true);
    }
    skip.addEventListener('click', function () { ssSet('mfs-play', '1'); dismiss(); });
    /* the game's window-level key handlers call preventDefault on Enter/Space: keep them away from the overlay */
    ['keydown', 'keyup'].forEach(function (n) { ov.addEventListener(n, function (e) { e.stopPropagation(); }); });

    evsW.forEach(function (n) { root.addEventListener(n, update, { passive: true }); });
    if (vv) { vv.addEventListener('resize', update); vv.addEventListener('scroll', update); }
    document.addEventListener('visibilitychange', onVis);
    startPoll();

    api.refresh = update;
    api.dismiss = function () { dismiss(); };
    api.destroy = function () {
      unwire(); hudStop();
      dismissed = true;
      setBlocked(false);
      layer.classList.remove('mfs-lock', 'mfs-blocked'); layer.style.height = '';
      html.classList.remove('mfs-on');
      [spacer, ov, probe, style, live].forEach(function (n) { if (n.parentNode) n.parentNode.removeChild(n); });
    };
    api.state = function () {
      return { playable: playable, seen: seen, h: viewH(), noGrowth: noGrowth, info: info, shown: shown, dismissed: dismissed };
    };
    hudInfo = function () { return info; };

    hudStart();
    update();
    hudDraw();
    return api;
  }

  root.MobileFullscreen = { init: init, detect: detect };
})(window);
