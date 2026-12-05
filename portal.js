/* modd.io portal export: the play page's stand-in (see https://www.modd.io/llms.txt, "Portal export"). */
(function () {
  'use strict';
  var cfg = JSON.parse(document.getElementById('moddio-export').textContent);
  var frame = document.getElementById('moddio-game');
  var overlay = document.getElementById('moddio-overlay');
  var GUEST_KEY = 'moddio:portal-guest:' + cfg.game;

  function settle(p, ms) { return Promise.race([Promise.resolve(p), new Promise(function (r) { setTimeout(r, ms); })]); }
  function log() { try { console.log.apply(console, ['[moddio portal]'].concat([].slice.call(arguments))); } catch (e) { /* no console */ } }
  function storeGet(k) { try { return window.localStorage.getItem(k); } catch (e) { return null; } }
  function storeSet(k, v) { try { window.localStorage.setItem(k, v); } catch (e) { /* no storage */ } }

  // ---- The portal's SDK, behind one small interface --------------------------------------------
  var noop = function () {};
  function plain() {
    return {
      name: 'none', init: function () { return Promise.resolve(); }, loadingStart: noop, loadingDone: noop, gameplayStart: noop, gameplayStop: noop, happytime: noop,
      midgame: function () { return Promise.resolve(); }, rewarded: function () { return Promise.resolve(false); }, user: function () { return Promise.resolve(null); },
    };
  }
  function crazygames() {
    var a = plain();
    a.name = 'crazygames';
    var sdk = function () { return window.CrazyGames && window.CrazyGames.SDK; };
    var on = false;
    a.init = function () {
      if (!sdk()) { log('the CrazyGames SDK did not load'); return Promise.resolve(); }
      return Promise.resolve(sdk().init()).then(function () {
        // 'disabled' (not on CrazyGames nor localhost): every call would throw.
        on = sdk().environment !== 'disabled';
        log('CrazyGames SDK', sdk().environment);
      }, function (e) { log('CrazyGames SDK init failed', e); });
    };
    var call = function (f) { if (!on) return; try { f(sdk()); } catch (e) { log('CrazyGames SDK call failed', e); } };
    a.loadingStart = function () { call(function (s) { s.game.loadingStart(); }); };
    a.loadingDone = function () { call(function (s) { s.game.loadingStop(); }); };
    a.gameplayStart = function () { call(function (s) { s.game.gameplayStart(); }); };
    a.gameplayStop = function () { call(function (s) { s.game.gameplayStop(); }); };
    a.happytime = function () { call(function (s) { s.game.happytime(); }); };
    var ad = function (kind, pause) {
      return new Promise(function (resolve) {
        if (!on) return resolve(false);
        var started = false;
        var end = function (ok) { if (started) pause(false); resolve(ok); };
        try {
          sdk().ad.requestAd(kind, {
            adStarted: function () { started = true; pause(true); },
            adFinished: function () { end(true); },
            adError: function (e) { log('ad', kind, e && e.code); end(false); },
          });
        } catch (e) { log('ad failed', e); resolve(false); }
      });
    };
    a.midgame = function (pause) { return ad('midgame', pause).then(function () {}); };
    a.rewarded = function (pause) { return ad('rewarded', pause); };
    // The player's CrazyGames account, when they are signed in there: modd.io checks the token.
    a.user = function () {
      if (!on || !sdk().user || !sdk().user.isUserAccountAvailable) return Promise.resolve(null);
      return Promise.resolve(sdk().user.getUser()).then(function (u) {
        if (!u) return null;
        return Promise.resolve(sdk().user.getUserToken({ signingKeyType: 'IN_GAME_AUTH' })).then(function (t) { return t ? { token: t } : null; });
      }).catch(function () { return null; });
    };
    return a;
  }
  function poki() {
    var a = plain();
    a.name = 'poki';
    var on = false;
    a.init = function () {
      if (!window.PokiSDK) { log('the Poki SDK did not load'); return Promise.resolve(); }
      // Poki: go on into the game whether or not init worked (an ad blocker fails it).
      return Promise.resolve(window.PokiSDK.init()).then(function () { on = true; }, function (e) { on = true; log('Poki SDK init failed', e); });
    };
    var call = function (f) { if (!on || !window.PokiSDK) return; try { f(window.PokiSDK); } catch (e) { log('Poki SDK call failed', e); } };
    a.loadingDone = function () { call(function (s) { s.gameLoadingFinished(); }); };
    a.gameplayStart = function () { call(function (s) { s.gameplayStart(); }); };
    a.gameplayStop = function () { call(function (s) { s.gameplayStop(); }); };
    a.midgame = function (pause) {
      if (!on || !window.PokiSDK) return Promise.resolve();
      var paused = false;
      return Promise.resolve(window.PokiSDK.commercialBreak(function () { paused = true; pause(true); }))
        .catch(function () {}).then(function () { if (paused) pause(false); });
    };
    a.rewarded = function (pause) {
      if (!on || !window.PokiSDK) return Promise.resolve(false);
      var paused = false;
      return Promise.resolve(window.PokiSDK.rewardedBreak(function () { paused = true; pause(true); }))
        .then(function (ok) { return ok === true; }, function () { return false; })
        .then(function (ok) { if (paused) pause(false); return ok; });
    };
    return a;
  }
  // ---- Y8 (written into export/y8/portal.js by tools/export.mjs; the Y8 build only) ------------
  // Y8's SDK (https://docs.y8.com/sdk/intro/): y8.sdk().init({ appId, autoLogin }, { gameId, ... }),
  // login() / onAuth() for Y8 accounts, showAd({ type: 'next' | 'reward', ... }) for ads. Y8 runs the
  // preroll itself before the game shows ("never request preroll"); the midgame ad is 'next' at the
  // respawn wait, the rewarded one 'reward'. Pausing happens in beforeAd / afterAd, as Y8 asks.
  // Payments: Y8 sells in-game items through its Xsolla integration (set up with Y8 per game, no
  // public JS API); this game sells nothing on portals, so purchase() answers "not available" and
  // nothing in the game calls it (see README "Y8").
  function y8() {
    var a = plain();
    a.name = 'y8';
    var conf = cfg.y8 || {};
    var sdk = null, on = false, ads = false, user = null;
    var accountFns = [];
    a.init = function () {
      if (!conf.appId) { log('no Y8 app id in this build (Y8_APP_ID): Y8 sign-in and ads are off'); return Promise.resolve(); }
      return new Promise(function (resolve) {
        var started = false;
        function start() {
          if (started) return;
          started = true;
          try { sdk = window.y8.sdk(); } catch (e) { log('the Y8 SDK failed', e); return resolve(); }
          var appConfig = { appId: conf.appId, autoLogin: true };
          var adConfig = conf.gameId ? { gameId: conf.gameId, preloadAdBreaks: 'auto', sound: 'on', onReady: function () { log('Y8 ads ready'); } } : null;
          try {
            sdk.onAuth(function (u, err) {
              if (err) log('Y8 sign-in:', err.code || err.message || err);
              user = u || null;
              for (var i = 0; i < accountFns.length; i++) accountFns[i]();
            });
          } catch (e) { log('Y8 onAuth failed', e); }
          var r;
          try { r = adConfig ? sdk.init(appConfig, adConfig) : sdk.init(appConfig); } catch (e) { log('Y8 SDK init failed', e); return resolve(); }
          on = true;
          ads = !!adConfig;
          log('Y8 SDK', ads ? 'with ads' : 'without ads (no Y8_GAME_ID)');
          try { user = sdk.getUser() || user; } catch (e) { /* not yet */ }
          Promise.resolve(r).then(function () { resolve(); }, function (e) { log('Y8 SDK init failed', e); resolve(); });
        }
        window.addEventListener('y8sdk.ready', start, { once: true });
        // The SDK script is async and may have loaded before this listened (Y8's docs: the most
        // common reason an SDK "does nothing").
        if (window.y8 && window.y8.emitReadyEvent) window.y8.emitReadyEvent();
        // Blocked (an ad blocker) or offline: go on as a guest without ads.
        var gone = function () { if (!started && !window.y8) { log('the Y8 SDK did not load'); resolve(); } };
        if (document.readyState === 'complete') gone(); else window.addEventListener('load', gone, { once: true });
      });
    };
    a.ads = function () { return on && ads; };
    var show = function (opts, pause, timeoutMs) {
      return new Promise(function (resolve) {
        var paused = false, done = false;
        var end = function () { if (done) return; done = true; if (paused) { paused = false; pause(false); } resolve(); };
        opts.beforeAd = function () { paused = true; pause(true); };
        opts.afterAd = function () { if (paused) { paused = false; pause(false); } };
        opts.adBreakDone = function (info) { log('Y8 ad', opts.type, info && info.breakStatus); end(); };
        // adBreakDone doesn't come when the ad system never loaded: don't wait for it then.
        setTimeout(function () { if (!paused) end(); }, timeoutMs);
        setTimeout(end, 120000);
        try {
          var p = sdk.showAd(opts);
          if (p && typeof p.catch === 'function') p.catch(function (e) { log('Y8 ad failed', e && (e.code || e.message)); end(); });
        } catch (e) { log('Y8 ad failed', e); end(); }
      });
    };
    a.midgame = function (pause) {
      if (!a.ads()) return Promise.resolve();
      return show({ type: 'next', name: 'respawn' }, pause, 6000).then(function () {});
    };
    a.rewarded = function (pause) {
      if (!a.ads()) return Promise.resolve(false);
      var opts = { type: 'reward', name: 'reward' };
      var viewed = false;
      opts.beforeReward = function (showAdFn) { showAdFn(); };
      opts.adViewed = function () { viewed = true; };
      opts.adDismissed = function () { viewed = false; };
      return show(opts, pause, 10000).then(function () { return viewed; });
    };
    a.signedIn = function () { return user && user.nickname ? String(user.nickname) : null; };
    a.canLogin = function () { return on; };
    // Straight from the player's click (the game frame's button): off Y8's own page it is a popup.
    a.login = function () { if (!on) return; try { sdk.login(); } catch (e) { log('Y8 login failed', e); } };
    a.onAccount = function (f) { accountFns.push(f); };
    // In-game purchases through Y8's Xsolla integration: none on sale in this build (hidden).
    a.purchase = function (sku) { log('purchase', sku, ': nothing is for sale in this build'); return Promise.resolve({ ok: false, error: 'not_available' }); };
    return a;
  }
  var portal = y8();

  // ---- Portal events: the game's own calls, else the defaults ---------------------------------
  var loaded = false, playing = false, manual = false, adBusy = false;
  // The game's SDK knows portals (@moddio/client portal.ts says hello as it loads): it reports
  // loading done itself, else when it first plays. A build from before portals doesn't: for it,
  // loading is done when its page has loaded (it may wait at its own start screen).
  var sdkGame = false;
  function loadingDone() { if (loaded) return; loaded = true; portal.loadingDone(); }
  function gameplay(on) {
    if (on === playing) return;
    playing = on;
    if (on) portal.gameplayStart(); else portal.gameplayStop();
  }
  function pauseGame(paused) {
    toFrame({ type: 'moddio:ad-pause', paused: paused });
    // For games that don't listen: their media muted, and the keyboard leaves them (keys held go up).
    try {
      var doc = frame.contentDocument;
      var media = doc ? doc.querySelectorAll('audio, video') : [];
      for (var i = 0; i < media.length; i++) {
        if (paused) { media[i].dataset.moddioMuted = media[i].muted ? '1' : '0'; media[i].muted = true; }
        else if (media[i].dataset.moddioMuted === '0') media[i].muted = false;
      }
      if (paused) frame.contentWindow.blur(); else frame.focus();
    } catch (e) { /* not reachable */ }
    frame.style.pointerEvents = paused ? 'none' : '';
  }
  function ad(kind) {
    if (adBusy) return Promise.resolve(false);
    adBusy = true;
    var was = playing;
    gameplay(false);
    var p = kind === 'rewarded' ? portal.rewarded(pauseGame) : portal.midgame(pauseGame).then(function () { return true; });
    return p.then(function (ok) { adBusy = false; if (was) gameplay(true); return ok; }, function () { adBusy = false; if (was) gameplay(true); return false; });
  }

  // ---- modd.io: tickets and servers -----------------------------------------------------------
  var join = null; // { ticket, expiresAt, room, roomUrl, player, used }
  var atMenu = cfg.menu === true;
  var joining = null;
  var lastSwitch = 0;
  // The portal account's token, asked for again for every join: CrazyGames' last an hour (its SDK
  // refreshes them), and a stale one would make the player someone else mid-session.
  function accountToken() { return settle(portal.user(), 4000).then(function (u) { return u && u.token ? u.token : null; }, function () { return null; }); }

  function api(path, body) {
    var opts = body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : { method: 'GET' };
    opts.credentials = 'omit';
    return fetch(cfg.site + path, opts).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) {
        if (!r.ok) { var e = new Error(d.error || ('modd.io answered ' + r.status)); e.code = d.code || ''; e.status = r.status; throw e; }
        return d;
      });
    }, function () { var e = new Error('Could not reach the game servers. Check your connection.'); e.code = 'network'; throw e; });
  }
  function ask(room, region, reconnect) {
    var body = { game: cfg.game, sim: cfg.sim, portal: cfg.target };
    if (room) body.room = room;
    if (region) body.region = region;
    if (reconnect) body.reconnect = true;
    var guest = storeGet(GUEST_KEY);
    if (guest) body.guest = guest;
    return accountToken().then(function (token) {
      if (token) body.crazygamesToken = token;
      return api('/api/portal/join', body);
    }).then(function (d) {
      if (d.guest) storeSet(GUEST_KEY, d.guest);
      join = { ticket: d.ticket, expiresAt: d.expiresAt, room: d.room.name, roomUrl: d.roomUrl, player: d.player, used: false };
      atMenu = false;
      return join;
    });
  }
  function enter(room, region) {
    if (joining) return joining;
    joining = ask(room, region, false).then(function (j) { joining = null; return j; }, function (e) { joining = null; throw e; });
    return joining;
  }
  function freshTicket() {
    if (!join) return enter();
    if (!join.used && join.expiresAt - Date.now() / 1000 > 10) return Promise.resolve(join);
    var name = join.room;
    return ask(name, null, true).catch(function (e) {
      // The room closed (a new version was deployed, or it emptied): on into a new one.
      if (e.code === 'room_gone' || e.code === 'other_version') { join = null; return enter(); }
      throw e;
    });
  }
  function sendTicket() {
    freshTicket().then(function (j) {
      j.used = true;
      toFrame({ type: 'moddio:ticket', ticket: j.ticket, roomUrl: j.roomUrl, room: j.room, player: j.player });
    }, showError);
  }

  function toFrame(msg) { try { frame.contentWindow.postMessage(msg, location.origin === 'null' ? '*' : location.origin); } catch (e) { /* frame gone */ } }

  window.addEventListener('message', function (ev) {
    if (ev.source !== frame.contentWindow) return;
    var m = ev.data;
    if (!m || typeof m.type !== 'string') return;
    var requestId = String(m.requestId || '').slice(0, 64);
    switch (m.type) {
      case 'moddio:ready':
      case 'moddio:need-ticket':
        sendTicket();
        break;
      case 'moddio:stage-ask':
        // A game with its own menu has loaded when it shows it.
        if (atMenu && !join) loadingDone();
        toFrame({ type: 'moddio:stage', stage: atMenu && !join ? 'menu' : 'room' });
        break;
      case 'moddio:join': {
        var room = typeof m.room === 'string' && m.room ? m.room.slice(0, 200) : undefined;
        var region = typeof m.region === 'string' ? m.region.slice(0, 8) : undefined;
        var failed = function (error) { toFrame({ type: 'moddio:join-failed', requestId: requestId, room: room || null, error: String(error).slice(0, 200) }); };
        if (m.watch === true) { failed('Watching isn’t available here.'); break; }
        if (join) { failed('Already in a server: switchRoom moves to another.'); break; }
        if (Date.now() - lastSwitch < 2000) { failed('Wait a moment before joining again.'); break; }
        lastSwitch = Date.now();
        enter(room, region).then(function (j) { toFrame({ type: 'moddio:joined', requestId: requestId, room: j.room }); }, function (e) { failed(e.message); });
        break;
      }
      case 'moddio:leave':
        if (!join || !cfg.menu) { toFrame({ type: 'moddio:left', requestId: requestId, ok: false, error: join ? 'This game has no menu to go back to.' : 'Not in a server.' }); break; }
        join = null;
        atMenu = true;
        gameplay(false);
        toFrame({ type: 'moddio:left', requestId: requestId, ok: true });
        break;
      case 'moddio:rooms-ask':
        api('/api/portal/rooms?game=' + encodeURIComponent(cfg.game) + '&sim=' + encodeURIComponent(cfg.sim)).then(function (d) {
          toFrame({ type: 'moddio:rooms', requestId: requestId, current: join ? join.room : null, region: d.region || null, regions: d.regions || [], rooms: d.rooms || [] });
        }, function (e) {
          toFrame({ type: 'moddio:rooms', requestId: requestId, current: join ? join.room : null, rooms: [], error: e.message });
        });
        break;
      case 'moddio:switch-room': {
        var to = typeof m.room === 'string' ? m.room.slice(0, 200) : '';
        var where = (to === 'new' || to === 'region') && typeof m.region === 'string' ? m.region.slice(0, 8) : undefined;
        var refuse = function (error) { toFrame({ type: 'moddio:switch-failed', requestId: requestId, room: to, error: String(error).slice(0, 200) }); };
        if (!to) { refuse('No server named.'); break; }
        if (m.watch === true) { refuse('Watching isn’t available here.'); break; }
        if (join && join.room === to) { refuse('Already in that server.'); break; }
        if (Date.now() - lastSwitch < 2000 || joining) { refuse('Wait a moment before switching servers again.'); break; }
        lastSwitch = Date.now();
        var before = join;
        join = null;
        enter(to, where).then(function () { gameplay(false); reloadFrame(); }, function (e) { join = before; refuse(e.message); });
        break;
      }
      case 'moddio:offer':
        // modd.io's token shop is not part of portal builds (llms.txt: portal.shopAvailable()).
        toFrame({ type: 'moddio:offer-result', requestId: requestId, ok: false, product: String(m.product || '').slice(0, 64), error: 'The shop isn’t available in this version of the game.' });
        break;
      case 'moddio:project-save':
        toFrame({ type: 'moddio:project-saved', requestId: requestId, ok: false, code: 'not_preview', error: 'Saving to the project works only in a preview of the draft on modd.io.' });
        break;
      case 'moddio:status':
        // The SDK reports 'playing' once the game runs in its room: loaded, and (unless the game
        // reports its own gameplay) playing.
        if (m.status === 'playing') { loadingDone(); if (!manual && !adBusy) gameplay(true); }
        break;
      case 'moddio:replaced':
        gameplay(false);
        showError({ message: 'You are playing this game in another tab.' });
        break;
      case 'moddio:error':
        log('game error:', String(m.message || ''));
        break;
      case 'moddio:portal':
        if (m.call === 'loading-done') loadingDone();
        else if (m.call === 'gameplay-start') { manual = true; loadingDone(); if (!adBusy) gameplay(true); }
        else if (m.call === 'gameplay-stop') { manual = true; gameplay(false); }
        else if (m.call === 'happytime') portal.happytime();
        else if (m.call === 'manual') manual = true;
        else if (m.call === 'hello') sdkGame = true;
        break;
      case 'moddio:ad': {
        var kind = m.kind === 'rewarded' ? 'rewarded' : 'midgame';
        ad(kind).then(function (ok) { toFrame({ type: 'moddio:ad-result', requestId: requestId, kind: kind, ok: !!ok, rewarded: kind === 'rewarded' && ok === true }); });
        break;
      }
    }
  });

  // ---- The page --------------------------------------------------------------------------------
  function hideOverlay() { overlay.hidden = true; overlay.textContent = ''; }
  function showError(e) {
    log('error:', e && e.message);
    overlay.hidden = false;
    overlay.textContent = '';
    var p = document.createElement('p');
    p.textContent = (e && e.message) || 'Something went wrong.';
    var b = document.createElement('button');
    b.type = 'button';
    b.textContent = 'Try again';
    b.onclick = function () { hideOverlay(); join = null; reloadFrame(); };
    overlay.appendChild(p);
    overlay.appendChild(b);
  }
  function gameUrl() { return 'game/index.html?moddio_portal=poki'; }
  function reloadFrame() { frame.src = gameUrl() + '&r=' + Date.now().toString(36); }
  // Keys and the wheel meant for the game must not scroll the portal's page; a list the game
  // scrolls itself (a shop) still scrolls.
  function scrollable(el, win) {
    for (; el && el.nodeType === 1; el = el.parentElement) {
      var o = win.getComputedStyle(el).overflowY;
      if ((o === 'auto' || o === 'scroll') && el.scrollHeight > el.clientHeight) return true;
    }
    return false;
  }
  function noScroll(win) {
    try {
      win.addEventListener('keydown', function (e) {
        var t = e.target && e.target.tagName;
        if (t === 'INPUT' || t === 'TEXTAREA' || t === 'SELECT' || (e.target && e.target.isContentEditable)) return;
        if ([' ', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown'].indexOf(e.key) >= 0) e.preventDefault();
      });
      win.addEventListener('wheel', function (e) { if (!scrollable(e.target, win)) e.preventDefault(); }, { passive: false });
    } catch (e) { /* not reachable */ }
  }
  noScroll(window);
  frame.addEventListener('load', function () {
    try { noScroll(frame.contentWindow); } catch (e) { /* no access */ }
    if (!overlay.firstChild) hideOverlay();
    frame.focus();
    setTimeout(function () { if (!sdkGame) loadingDone(); }, 500);
  });
  document.addEventListener('pointerdown', function () { if (!adBusy) frame.focus(); });

  // ---- Y8 account and pausing (written into export/y8/portal.js by tools/export.mjs) -----------
  // The game frame shows "Sign in with Y8" / "Signed in as <name>" from these messages
  // (client/portalaccount.ts) and asks for the sign-in with 'moddio:portal-login'.
  function sendAccount() {
    if (!portal.canLogin || !portal.canLogin()) return;
    toFrame({ type: 'moddio:portal-account', provider: 'Y8', name: portal.signedIn(), canLogin: true });
  }
  if (portal.onAccount) portal.onAccount(sendAccount);
  window.addEventListener('message', function (ev) {
    if (ev.source !== frame.contentWindow || !ev.data) return;
    if (ev.data.type === 'moddio:portal-login') portal.login();
    else if (ev.data.type === 'moddio:portal-account-ask') sendAccount();
  });
  frame.addEventListener('load', sendAccount);
  // Y8 asks games to pause and mute while hidden: the game's sounds and input stop as for an ad
  // (the room plays on: it's multiplayer).
  var hiddenPaused = false;
  document.addEventListener('visibilitychange', function () {
    if (adBusy) return;
    if (document.hidden && !hiddenPaused) { hiddenPaused = true; toFrame({ type: 'moddio:ad-pause', paused: true }); }
    else if (!document.hidden && hiddenPaused) { hiddenPaused = false; toFrame({ type: 'moddio:ad-pause', paused: false }); }
  });
  // For Y8's review and for testing: what this page does with Y8 (no secrets in it).
  window.braainsY8 = {
    get signedIn() { return portal.signedIn(); },
    login: function () { portal.login(); },
    midgameAd: function () { return ad('midgame'); },
    rewardedAd: function () { return ad('rewarded'); },
    purchase: function (sku) { return portal.purchase(sku); },
  };

  // A portal SDK whose init never settles (blocked, broken) must not keep the game from loading.
  settle(portal.init(), 8000).then(function () { portal.loadingStart(); }, function () {}).then(function () {
    frame.src = gameUrl();
  });
})();
