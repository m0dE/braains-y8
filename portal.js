/* modd.io portal export: the play page's stand-in (see https://www.modd.io/llms.txt, "Portal export"). */
(function () {
  'use strict';
  var cfg = JSON.parse(document.getElementById('moddio-export').textContent);
  var frame = document.getElementById('moddio-game');
  var overlay = document.getElementById('moddio-overlay');
  var dialog = document.getElementById('moddio-dialog');
  var versionLine = document.getElementById('moddio-version');
  var GUEST_KEY = 'moddio:portal-guest:' + cfg.game;
  // The version the frame runs: cfg.sim (a pinned export's game/), else the live version's (followLive).
  var live = null; // { version, label, sim, frame, menu } from /api/portal/live
  var sim = cfg.sim;
  var menu = cfg.menu === true;

  function settle(p, ms) { return Promise.race([Promise.resolve(p), new Promise(function (r) { setTimeout(r, ms); })]); }
  function log() { try { console.log.apply(console, ['[moddio portal]'].concat([].slice.call(arguments))); } catch (e) { /* no console */ } }
  function storeGet(k) { try { return window.localStorage.getItem(k); } catch (e) { return null; } }
  function storeSet(k, v) { try { window.localStorage.setItem(k, v); } catch (e) { /* no storage */ } }

  // ---- The portal's SDK, behind one small interface --------------------------------------------
  var noop = function () {};
  function plain() {
    return {
      name: 'none', init: function () { return Promise.resolve(); }, loadingStart: noop, loadingDone: noop, gameplayStart: noop, gameplayStop: noop, happytime: noop,
      midgame: function () { return Promise.resolve(); }, rewarded: function () { return Promise.resolve(false); },
    };
  }
  function crazygames() {
    var a = plain();
    a.name = 'crazygames';
    var sdk = function () { return window.CrazyGames && window.CrazyGames.SDK; };
    var on = false;
    /** The SDK once it works here (on CrazyGames or localhost), else null. */
    a.sdk = function () { return on ? sdk() : null; };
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

  // ---- What a portal's build adds (the CrazyGames build: chat and sign-in, portal-chat.ts) ---------------------
  var ext = {
    /** Before the game's frame loads: a sign-in, waited on for a few seconds. */
    init: function () { return Promise.resolve(); },
    /** The room the player is in now (null: none). */
    room: noop,
    /** The player is in gameplay now (true) or not (the game's menu, a death, an ad): portal gameplay start / stop. */
    playing: noop,
    /** A message from the game this build handles itself: true if it did. */
    message: function () { return false; },
    /** The game's frame loaded (its window). */
    frameLoaded: noop,
    /** An element of this build's own UI (the page leaves its focus alone). */
    owns: function () { return false; },
    /** The signed-in player's portal token (modd.io), else ''. */
    token: function () { return ''; },
    /** modd.io ended the sign-in (401 signed_out): the player is a guest again. */
    signedOut: noop,
  };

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
    showVersion();
    ext.playing(on);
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
  var atMenu = menu;
  var joining = null;
  var lastSwitch = 0;
  var versionLabel = ''; // "Version 119": the version the export's rooms run
  var replaced = false; // the player joined again in another tab, which has the seat now
  // A click in the game's frame activates this page too; a browser without userActivation is trusted.
  function clicked() { return !navigator.userActivation || navigator.userActivation.isActive; }

  function api(path, body, headers) {
    var opts = body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : { method: 'GET', headers: {} };
    opts.credentials = 'omit';
    var token = ext.token();
    if (token) opts.headers.Authorization = 'Bearer ' + token;
    for (var h in headers || {}) opts.headers[h] = headers[h];
    return fetch(cfg.site + path, opts).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) {
        if (!r.ok) { var e = new Error(d.error || ('modd.io answered ' + r.status)); e.code = d.code || ''; e.status = r.status; e.live = d.live || null; throw e; }
        return d;
      });
    }, function () { var e = new Error('Could not reach the game servers. Check your connection.'); e.code = 'network'; throw e; });
  }
  function ask(room, region, reconnect) {
    var body = { game: cfg.game, sim: sim, portal: cfg.target };
    if (live) body.followLive = true;
    if (room) body.room = room;
    if (region) body.region = region;
    if (reconnect) body.reconnect = true;
    var guest = storeGet(GUEST_KEY);
    if (guest) body.guest = guest;
    return api('/api/portal/join', body).catch(function (e) {
      // The sign-in ended (expired, signed out everywhere, banned): on as the guest.
      if (e.code !== 'signed_out' || !ext.token()) throw e;
      ext.signedOut();
      return api('/api/portal/join', body);
    }).then(function (d) {
      if (d.guest) storeSet(GUEST_KEY, d.guest);
      if (d.release && typeof d.release.label === 'string') versionLabel = d.release.label.slice(0, 60);
      join = { ticket: d.ticket, expiresAt: d.expiresAt, room: d.room.name, roomUrl: d.roomUrl, player: d.player, used: false };
      atMenu = false;
      showVersion();
      ext.room(join.room);
      return join;
    });
  }
  // Back into the room the player is in (its seat, even when full); if it closed (a new version was deployed, or it
  // emptied), on into a new one.
  function rejoin(room) {
    return ask(room, null, true).catch(function (e) {
      if (e.code === 'room_gone' || e.code === 'other_version') return ask();
      throw e;
    });
  }
  function enter(room, region, same) {
    if (joining) return joining;
    joining = (same ? rejoin(room) : ask(room, region, false)).then(function (j) { joining = null; return j; }, function (e) { joining = null; throw e; });
    return joining;
  }
  /** Into that server (same: the one it is in, again) and the game loads afresh there; join is kept if it fails. */
  function moveTo(room, region, same) {
    var before = join;
    join = null;
    return enter(room, region, same).then(function () { replaced = false; hideDialog(); gameplay(false); reloadFrame(); }, function (e) { join = before; throw e; });
  }
  function freshTicket() {
    if (!join) return enter();
    if (!join.used && join.expiresAt - Date.now() / 1000 > 10) return Promise.resolve(join);
    return rejoin(join.room);
  }
  function sendTicket() {
    freshTicket().then(function (j) {
      j.used = true;
      toFrame({ type: 'moddio:ticket', ticket: j.ticket, roomUrl: j.roomUrl, room: j.room, player: j.player, versionLabel: versionLabel || undefined });
    }, function (e) { if (!newVersion(e)) showError(e); });
  }

  // The live version's frame is on the games host, its origin opaque (sandboxed): '*', as modd.io's play page posts.
  function toFrame(msg) { try { frame.contentWindow.postMessage(msg, live || location.origin === 'null' ? '*' : location.origin); } catch (e) { /* frame gone */ } }

  // ---- Following the live version (cfg.followLive) ---------------------------------------------
  function setLive(d) {
    if (!d || typeof d.sim !== 'string' || typeof d.frame !== 'string' || !/^https?:[/][/]/.test(d.frame)) throw new Error('modd.io sent no version to play.');
    live = d;
    sim = d.sim;
    menu = d.menu === true;
    // The live version decides whether the game opens at its menu, not the folder the export was made from.
    if (!join) atMenu = menu;
    if (typeof d.label === 'string') versionLabel = d.label.slice(0, 60);
    showVersion();
  }
  function fetchLive() { return api('/api/portal/live?game=' + encodeURIComponent(cfg.game)).then(setLive); }
  /** modd.io refused the frame's version (409 new_version, with the live one): the new client loads, and joins afresh. */
  function newVersion(e) {
    if (!live || !e || e.code !== 'new_version') return false;
    try { setLive(e.live); } catch (x) { showError(x); return true; }
    log('new version', versionLabel);
    join = null;
    atMenu = menu;
    replaced = false;
    hideDialog();
    gameplay(false);
    ext.room(null);
    reloadFrame();
    return true;
  }

  window.addEventListener('message', function (ev) {
    if (ev.source !== frame.contentWindow) return;
    var m = ev.data;
    if (!m || typeof m.type !== 'string') return;
    var requestId = String(m.requestId || '').slice(0, 64);
    if (ext.message(m)) return;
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
        enter(room, region).then(function (j) { toFrame({ type: 'moddio:joined', requestId: requestId, room: j.room }); }, function (e) { if (!newVersion(e)) failed(e.message); });
        break;
      }
      case 'moddio:leave':
        if (!join || !menu) { toFrame({ type: 'moddio:left', requestId: requestId, ok: false, error: join ? 'This game has no menu to go back to.' : 'Not in a server.' }); break; }
        join = null;
        atMenu = true;
        gameplay(false);
        ext.room(null);
        toFrame({ type: 'moddio:left', requestId: requestId, ok: true });
        break;
      case 'moddio:rooms-ask':
        // A join in flight (the first ticket) settles first, so the game is told the server it is joining (it waits 10 s at most).
        Promise.race([(joining || Promise.resolve()).catch(function () {}), new Promise(function (r) { setTimeout(r, 8000); })]).then(function () {
          return api('/api/portal/rooms?game=' + encodeURIComponent(cfg.game) + '&sim=' + encodeURIComponent(sim) + (live ? '&followLive=1' : ''));
        }).then(function (d) {
          toFrame({ type: 'moddio:rooms', requestId: requestId, current: join ? join.room : null, region: d.region || null, regions: d.regions || [], rooms: d.rooms || [] });
        }, function (e) {
          if (newVersion(e)) return;
          toFrame({ type: 'moddio:rooms', requestId: requestId, current: join ? join.room : null, rooms: [], error: e.message });
        });
        break;
      case 'moddio:switch-room': {
        var to = typeof m.room === 'string' ? m.room.slice(0, 200) : '';
        var where = (to === 'new' || to === 'region') && typeof m.region === 'string' ? m.region.slice(0, 8) : undefined;
        var refuse = function (error) { toFrame({ type: 'moddio:switch-failed', requestId: requestId, room: to, error: String(error).slice(0, 200) }); };
        if (!to) { refuse('No server named.'); break; }
        if (m.watch === true) { refuse('Watching isn’t available here.'); break; }
        // Taking the seat back from another tab only on the player's click (the game is told why).
        if (replaced && !clicked()) { refuse(REPLACED_WHY); break; }
        // The server it's in: asked again after the room refused, dropped or replaced it. Entered again, its seat kept.
        var same = !!join && join.room === to;
        if (joining || (!same && Date.now() - lastSwitch < 2000)) { refuse('Wait a moment before switching servers again.'); break; }
        lastSwitch = Date.now();
        moveTo(to, where, same).catch(function (e) { if (!newVersion(e)) refuse(e.message); });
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
        replaced = true;
        gameplay(false);
        // handled: the game's onRefused offers its own Play here (SDK playHere).
        if (!sdkGame || m.handled !== true) showReplaced();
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
  var REPLACED_WHY = 'You are playing in another tab. Playing here will disconnect the other tab.';
  function hideOverlay() { overlay.hidden = true; overlay.textContent = ''; }
  function hideDialog() { dialog.hidden = true; dialog.className = ''; dialog.textContent = ''; }
  function el(tag, text, cls) { var e = document.createElement(tag); if (text) e.textContent = text; if (cls) e.className = cls; return e; }
  /** Play here takes the seat back (the other tab is replaced); Not now leaves a small bar with Play here. */
  function showReplaced() {
    hideDialog();
    var box = el('div', '', 'box');
    box.appendChild(el('h2', 'You are playing in another tab'));
    box.appendChild(el('p', 'Playing here will disconnect the other tab.'));
    var row = el('div', '', 'row');
    var no = el('button', 'Not now', 'no');
    var go = el('button', 'Play here', 'go');
    no.type = go.type = 'button';
    no.onclick = function () { dialog.className = 'bar'; };
    go.onclick = function () {
      if (joining) return;
      hideDialog();
      overlay.hidden = false; // the spinner while it joins
      moveTo(join && join.room, undefined, !!join).catch(function (e) { if (!newVersion(e)) showError(e); });
    };
    row.appendChild(no);
    row.appendChild(go);
    box.appendChild(row);
    dialog.appendChild(box);
    dialog.hidden = false;
    try { go.focus(); } catch (e) { /* not focusable yet */ }
  }
  /** The optional version line (cfg.showVersion): while the player isn't in gameplay (the game's menu, a death). */
  function showVersion() {
    if (cfg.showVersion !== true) return;
    versionLine.textContent = versionLabel;
    versionLine.hidden = !versionLabel || playing;
  }
  function showError(e) {
    log('error:', e && e.message);
    overlay.hidden = false;
    overlay.textContent = '';
    var p = document.createElement('p');
    p.textContent = (e && e.message) || 'Something went wrong.';
    var b = document.createElement('button');
    b.type = 'button';
    b.textContent = 'Try again';
    b.onclick = function () {
      hideOverlay(); hideDialog(); join = null; replaced = false;
      // A following export that never got its version (modd.io unreachable at start) asks again.
      if (cfg.followLive === true && !live) start(); else reloadFrame();
    };
    overlay.appendChild(p);
    overlay.appendChild(b);
  }
  function gameUrl() { return 'game/index.html?moddio_portal=poki'; }
  // A following export frames the live version's client on the games host, with gameUrl()'s query (the portal).
  function frameSrc() { return live ? live.frame + (live.frame.indexOf('?') < 0 ? '?' : '&') + gameUrl().split('?')[1] : gameUrl(); }
  function reloadFrame() { frame.src = frameSrc() + '&r=' + Date.now().toString(36); }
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
    try { ext.frameLoaded(frame.contentWindow); } catch (e) { log('frame hook failed', e); }
    if (!overlay.firstChild) hideOverlay();
    frame.focus();
    setTimeout(function () { if (!sdkGame) loadingDone(); }, 500);
  });
  document.addEventListener('pointerdown', function (e) { if (!adBusy && !ext.owns(e.target)) frame.focus(); });



  // ==== The portal chat, read-only for guests (from the CrazyGames build's portal-chat.ts; tools/export.mjs portalChat) ===========================================================
  (function () {
    var session = null; // { token, name }
    var linked = true; // false: modd.io has no CrazyGames game for this game (no sign-in offered)
    var signingIn = null;
    var cg = function () { var s = portal.sdk && portal.sdk(); return s && s.user && s.user.isUserAccountAvailable ? s.user : null; };

    ext.token = function () { return session ? session.token : ''; };
    ext.signedOut = function () { session = null; chat.signedIn(); };

    /** The player's CrazyGames token → a modd.io sign-in. Resolves true once signed in. */
    function signIn() {
      if (signingIn) return signingIn;
      var u = cg();
      if (!u || !linked) return Promise.resolve(false);
      signingIn = Promise.resolve(u.getUser()).then(function (user) {
        if (!user) return false;
        return Promise.resolve(u.getUserToken()).then(function (token) {
          return api('/api/portal/crazygames/sign-in', { game: cfg.game, token: token });
        }).then(function (d) {
          if (!d.session || typeof d.session.token !== 'string') { log('CrazyGames sign-in: playing as a guest', d.guest); return false; }
          session = { token: d.session.token, name: String(d.session.name || '').slice(0, 40) };
          log('signed in as', session.name);
          chat.signedIn();
          return true;
        });
      }).then(function (ok) { signingIn = null; return ok; }, function (e) {
        signingIn = null;
        if (e && (e.code === 'crazygames_not_linked' || e.code === 'wrong_crazygames_game')) { linked = false; chat.signedIn(); }
        log('CrazyGames sign-in failed', e && (e.code || e.message || e));
        return false;
      });
      return signingIn;
    }
    /** Signed in after the game joined: back into the same server as the account. */
    function rejoinAsAccount() {
      if (!join || joining) return;
      moveTo(join.room, undefined, true).catch(showError);
    }
    ext.init = function () {
      var u = cg();
      if (!u) return Promise.resolve();
      try {
        u.addAuthListener(function (user) {
          if (!user || session) return;
          signIn().then(function (ok) { if (ok) rejoinAsAccount(); });
        });
      } catch (e) { log('CrazyGames auth listener failed', e); }
      return signIn().then(function (ok) {
        // Finished after the first ticket (a slow sign-in): the game joined as the guest; rejoin as the account. A
        // guest's ticket not yet handed over is dropped, so the game gets the account's.
        if (ok && join) { if (join.used) rejoinAsAccount(); else join = null; }
      });
    };

    // ---- The chat panel ---------------------------------------------------------------------------------------
    var style = document.createElement('style');
    // Light over the game: a faded, borderless panel that gets darker only while pointed at or typed in; no
    // scrollbar (the lines still scroll with the wheel, a drag or the keys).
    style.textContent = [
      '#moddio-chat{position:fixed;left:max(8px,env(safe-area-inset-left));bottom:max(8px,env(safe-area-inset-bottom));z-index:3;font:13px system-ui,sans-serif;color:rgba(243,244,246,.92);display:flex;flex-direction:column-reverse;align-items:flex-start;gap:6px;pointer-events:none}',
      '#moddio-chat>*{pointer-events:auto}',
      '#moddio-chat .mc-toggle{position:relative;width:34px;height:34px;border-radius:50%;border:0;background:rgba(0,0,0,.35);color:rgba(255,255,255,.85);display:grid;place-items:center;cursor:pointer;padding:0;transition:background .15s}',
      '#moddio-chat .mc-toggle:hover,#moddio-chat .mc-toggle:focus-visible{background:rgba(0,0,0,.6);color:#fff}',
      '#moddio-chat .mc-dot{position:absolute;top:3px;right:3px;width:8px;height:8px;border-radius:50%;background:#ef4444}',
      '#moddio-chat .mc-panel{width:min(260px,calc(100vw - 16px));display:flex;flex-direction:column;background:rgba(0,0,0,.28);border-radius:8px;overflow:hidden;position:relative;text-shadow:0 1px 2px rgba(0,0,0,.6);transition:background .15s}',
      '#moddio-chat .mc-panel:hover,#moddio-chat .mc-panel:focus-within{background:rgba(10,14,24,.68)}',
      '#moddio-chat .mc-close{position:absolute;top:2px;right:2px;z-index:1;width:22px;height:22px;border:0;border-radius:50%;background:none;color:rgba(255,255,255,.55);font:16px/22px system-ui,sans-serif;text-align:center;cursor:pointer;padding:0}',
      '#moddio-chat .mc-close:hover,#moddio-chat .mc-close:focus-visible{background:rgba(255,255,255,.12);color:#fff}',
      '#moddio-chat .mc-lines{list-style:none;margin:0;padding:5px 24px 4px 8px;overflow-y:auto;max-height:calc(6 * 1.35em + 9px);min-height:calc(2 * 1.35em);overscroll-behavior:contain;touch-action:pan-y;word-wrap:break-word;scrollbar-width:none;-ms-overflow-style:none}',
      '#moddio-chat .mc-lines::-webkit-scrollbar{display:none;width:0;height:0}',
      '#moddio-chat .mc-lines li{margin:0;line-height:1.35;cursor:pointer;border-radius:3px}',
      '#moddio-chat .mc-lines li:hover{background:rgba(255,255,255,.06)}',
      '#moddio-chat .mc-lines b{color:rgba(147,197,253,.95);font-weight:600}',
      '#moddio-chat .mc-lines .mc-announce{color:rgba(252,211,77,.95);cursor:default}',
      '#moddio-chat .mc-error{margin:0;padding:2px 8px;color:#fca5a5;font-size:12px}',
      '#moddio-chat .mc-form{display:flex;gap:4px;padding:4px}',
      '#moddio-chat .mc-input{flex:1;min-width:0;font:16px system-ui,sans-serif;padding:3px 7px;border-radius:5px;border:1px solid transparent;background:rgba(255,255,255,.08);color:#fff;touch-action:manipulation;outline:none}',
      '#moddio-chat .mc-input::placeholder{color:rgba(255,255,255,.45)}',
      '#moddio-chat .mc-input:focus{background:rgba(0,0,0,.35);border-color:rgba(255,255,255,.25)}',
      '#moddio-chat button.mc-send,#moddio-chat button.mc-signin{font:13px system-ui,sans-serif;padding:3px 10px;border-radius:5px;border:0;background:rgba(104,66,255,.75);color:#fff;cursor:pointer}',
      '#moddio-chat button.mc-send:hover,#moddio-chat button.mc-signin:hover{background:#6842ff}',
      '#moddio-chat .mc-signin{margin:4px}',
      '#moddio-chat .mc-menu{position:absolute;left:6px;right:6px;top:6px;z-index:2;background:#1f2937;border:1px solid #4b5563;border-radius:8px;padding:6px;display:flex;flex-direction:column;gap:2px;box-shadow:0 6px 20px rgba(0,0,0,.5);text-shadow:none}',
      '#moddio-chat .mc-menu p{margin:2px 6px 6px;color:#9ca3af;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '#moddio-chat .mc-menu button{font:inherit;text-align:left;padding:6px 8px;border:0;border-radius:5px;background:none;color:#f3f4f6;cursor:pointer}',
      '#moddio-chat .mc-menu button:hover{background:rgba(255,255,255,.08)}',
      '#moddio-chat .mc-menu button.mc-report{color:#fca5a5}',
      '#moddio-chat[hidden],#moddio-chat [hidden]{display:none!important}',
    ].join('\n');
    document.head.appendChild(style);

    var chat = (function () {
      var root = el('div');
      root.id = 'moddio-chat';
      root.hidden = true;
      var toggle = el('button', '', 'mc-toggle');
      toggle.type = 'button';
      toggle.setAttribute('aria-label', 'Chat');
      toggle.setAttribute('aria-expanded', 'false');
      var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('width', '20'); svg.setAttribute('height', '20'); svg.setAttribute('aria-hidden', 'true');
      var path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('fill', 'currentColor');
      path.setAttribute('d', 'M4 4h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H9l-5 4v-4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z');
      svg.appendChild(path);
      toggle.appendChild(svg);
      var dot = el('span', '', 'mc-dot');
      dot.hidden = true;
      toggle.appendChild(dot);
      var panel = el('div', '', 'mc-panel');
      panel.hidden = true;
      var closeButton = el('button', '\u00d7', 'mc-close');
      closeButton.type = 'button';
      closeButton.setAttribute('aria-label', 'Close chat');
      var list = el('ol', '', 'mc-lines');
      list.setAttribute('aria-live', 'polite');
      var errorLine = el('p', '', 'mc-error');
      errorLine.hidden = true;
      var form = el('form', '', 'mc-form');
      var input = el('input', '', 'mc-input');
      input.type = 'text'; input.maxLength = 200; input.autocomplete = 'off';
      input.setAttribute('enterkeyhint', 'send'); input.setAttribute('aria-label', 'Message'); input.placeholder = 'Say something';
      var send = el('button', 'Send', 'mc-send');
      send.type = 'submit';
      form.appendChild(input); form.appendChild(send);
      var signInButton = el('button', 'Sign in with CrazyGames to chat', 'mc-signin');
      signInButton.type = 'button';
      var menu = el('div', '', 'mc-menu');
      menu.hidden = true;
      panel.appendChild(closeButton); panel.appendChild(list); panel.appendChild(errorLine); panel.appendChild(form); panel.appendChild(signInButton); panel.appendChild(menu);
      root.appendChild(toggle); root.appendChild(panel);
      document.body.appendChild(root);

      var MUTE_KEY = 'moddio:portal-mutes:' + cfg.game;
      var localMutes = (function () { try { var a = JSON.parse(storeGet(MUTE_KEY) || '[]'); return Array.isArray(a) ? a.slice(0, 500) : []; } catch (e) { return []; } })();
      // Closed with the x: it stays a balloon (in later rooms and visits too) until opened again.
      var CLOSED_KEY = 'moddio:portal-chat-closed';
      var room = null, played = false, canChat = true, seen = null, lastActive = Date.now(), tick = 0, timer = null, sending = false, fromGame = false, gameLog = false, lines = [];

      function isOpen() { return !panel.hidden; }
      function focusGame() { try { frame.focus(); frame.contentWindow.focus(); } catch (e) { /* not reachable */ } }
      function setOpen(on) {
        panel.hidden = !on;
        toggle.hidden = on; // one or the other: the open panel has its own close
        menu.hidden = true;
        toggle.setAttribute('aria-expanded', String(on));
        if (on) { dot.hidden = true; list.scrollTop = list.scrollHeight; } else fromGame = false;
        focusGame();
      }
      function close() { input.value = ''; showChatError(''); setOpen(false); }
      /** Out of the box, back to the game: a panel the game's Enter opened collapses again, an open one stays. */
      function leave() { if (fromGame || gameLog) { close(); return; } input.value = ''; input.blur(); focusGame(); }
      function showChatError(t) { errorLine.textContent = t; errorLine.hidden = !t; }
      function showForm() {
        form.hidden = !(session && canChat);
        signInButton.hidden = !!session || !cg() || !linked;
      }
      function mutedHere(player) { return !session && localMutes.indexOf(player) >= 0; }

      function render() {
        list.textContent = '';
        if (gameLog) return;
        var shown = lines.filter(function (l) { return !mutedHere(l.player); }).slice(-50);
        for (var i = 0; i < shown.length; i++) {
          var l = shown[i];
          var li = el('li', '', l.announcement ? 'mc-announce' : '');
          var who = el('b', l.announcement ? '' : String(l.name || '') + ': ');
          li.appendChild(who);
          li.appendChild(document.createTextNode(l.media && !l.text ? '[picture]' : String(l.text || '')));
          if (!l.announcement && !l.mine) li.onclick = (function (line) { return function () { showMenu(line); }; })(l);
          list.appendChild(li);
        }
        if (isOpen()) list.scrollTop = list.scrollHeight;
      }

      function chatApi(query, body) {
        var guest = storeGet(GUEST_KEY);
        return api('/api/portal/chat' + (query || ''), body, !session && guest ? { 'X-Moddio-Guest': guest } : null).catch(function (e) {
          if (e.code === 'signed_out' && session) { ext.signedOut(); }
          throw e;
        });
      }

      function poll() {
        var r = room;
        if (!r) return;
        chatApi('?game=' + encodeURIComponent(cfg.game) + '&room=' + encodeURIComponent(r)).then(function (d) {
          if (room !== r) return;
          var got = Array.isArray(d.messages) ? d.messages : [];
          if (!seen || seen.room !== r) { seen = { room: r, ids: {} }; for (var i = 0; i < got.length; i++) seen.ids[got[i].id] = 1; }
          else {
            for (var j = 0; j < got.length; j++) {
              var m = got[j];
              if (seen.ids[m.id]) continue;
              seen.ids[m.id] = 1;
              lastActive = Date.now();
              if (m.announcement || mutedHere(m.player)) continue;
              toFrame({ type: 'moddio:chat', id: String(m.id), player: String(m.player), name: String(m.name || ''), text: String(m.text || '') });
              if (!isOpen() && !m.mine && !gameLog) dot.hidden = false;
            }
          }
          if (typeof d.canChat === 'boolean' && session) canChat = d.canChat;
          lines = got;
          showForm();
          render();
          if (d.notice && d.notice.text) showChatError(String(d.notice.text));
        }, function (e) { if (e.status !== 429) log('chat read failed', e.code || e.message); });
      }
      function schedule() {
        if (timer) clearInterval(timer);
        timer = null;
        if (!room) return;
        poll();
        timer = setInterval(function () {
          if (document.hidden) return;
          // A room nobody has written in for a minute is read every other tick (as the play page does).
          if (Date.now() - lastActive > 60000 && tick++ % 2) return;
          poll();
        }, 2000);
      }

      function showMenu(line) {
        menu.textContent = '';
        menu.appendChild(el('p', String(line.name || '')));
        var muted = session ? false : localMutes.indexOf(line.player) >= 0;
        var m = el('button', muted ? 'Unmute' : 'Mute');
        m.type = 'button';
        m.onclick = function () {
          menu.hidden = true;
          if (session) {
            chatApi('', { game: cfg.game, room: room, action: 'mute', player: line.player }).then(function () { showChatError('Muted. You won’t see their messages.'); poll(); }, function (e) { showChatError(e.message); });
          } else {
            if (muted) localMutes.splice(localMutes.indexOf(line.player), 1); else localMutes.push(line.player);
            storeSet(MUTE_KEY, JSON.stringify(localMutes));
            render();
          }
        };
        menu.appendChild(m);
        var rep = el('button', session ? 'Report' : 'Sign in to report', 'mc-report');
        rep.type = 'button';
        rep.hidden = !session && (!cg() || !linked);
        rep.onclick = function () {
          menu.hidden = true;
          if (!session) { signInButton.click(); return; }
          chatApi('', { game: cfg.game, room: room, action: 'report', message: String(line.id), reason: 'chat' }).then(function () { showChatError('Reported. Thanks.'); }, function (e) { showChatError(e.message); });
        };
        menu.appendChild(rep);
        var cancel = el('button', 'Cancel');
        cancel.type = 'button';
        cancel.onclick = function () { menu.hidden = true; };
        menu.appendChild(cancel);
        menu.hidden = false;
      }

      toggle.addEventListener('click', function () { fromGame = false; storeSet(CLOSED_KEY, ''); setOpen(true); });
      closeButton.addEventListener('click', function () { storeSet(CLOSED_KEY, '1'); close(); });
      input.addEventListener('keydown', function (e) {
        e.stopPropagation();
        if (e.isComposing) return;
        if (e.key === 'Escape' || (e.key === 'Enter' && !input.value.trim())) { e.preventDefault(); leave(); }
      });
      function newSendId() {
        try { return crypto.randomUUID(); } catch (e) { return 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 12); }
      }
      form.addEventListener('submit', function (e) {
        e.preventDefault();
        var text = input.value.trim();
        if (!text || !room || sending || !session) return;
        sending = true;
        showChatError('');
        chatApi('', { game: cfg.game, room: room, text: text, sendId: newSendId() }).then(function () {
          sending = false;
          input.value = '';
          lastActive = Date.now();
          poll();
          if ((fromGame || gameLog) && isOpen()) setOpen(false);
          else if (window.matchMedia && matchMedia('(pointer: fine)').matches) focusGame();
          else input.blur();
        }, function (err) {
          sending = false;
          showChatError((err && err.message) || 'That didn’t send.');
        });
      });
      signInButton.addEventListener('click', function () {
        var u = cg();
        if (!u) return;
        signInButton.disabled = true;
        showChatError('');
        // CrazyGames' own prompt, then the token as on launch; the game rejoins its server as the account.
        Promise.resolve().then(function () { return u.showAuthPrompt(); }).then(function (user) {
          if (!user) return false;
          return signIn();
        }, function (e) {
          var code = e && (e.code || e.message);
          if (code === 'userAlreadySignedIn') return signIn();
          if (code !== 'userCancelled') log('CrazyGames sign-in prompt failed', code);
          return false;
        }).then(function (ok) {
          signInButton.disabled = false;
          if (ok) rejoinAsAccount();
          else if (!session) showChatError(linked ? 'CrazyGames sign-in didn’t finish.' : 'Chat sign-in isn’t set up for this game yet.');
        });
      });

      showForm();
      /**
       * Shown only in a room, once the player has played there (the game's gameplay start, or its first frame for a
       * game that reports none): never at the game's menu or while it loads. It stays through deaths and ads in that
       * room. It opens by default, unless the player closed it, or the game draws its own chat log (just the balloon).
       */
      function reveal() {
        var show = !!room && played;
        if (show === !root.hidden) return;
        root.hidden = !show;
        if (!show) { setOpen(false); return; }
        if (!gameLog && storeGet(CLOSED_KEY) !== '1') setOpen(true);
        else setOpen(false);
      }
      return {
        setRoom: function (next) {
          if (next === room) return;
          room = next;
          played = false;
          seen = null;
          lines = [];
          list.textContent = '';
          showChatError('');
          reveal();
          schedule();
        },
        playing: function (on) {
          if (!on || played || !room) return;
          played = true;
          reveal();
        },
        signedIn: function () { canChat = true; showForm(); render(); },
        openFromGame: function () {
          if (!room || root.hidden) return;
          if (!isOpen()) { setOpen(true); fromGame = true; }
          else if (fromGame && form.hidden) { setOpen(false); return; }
          if (!form.hidden) input.focus();
        },
        setGameLog: function (on) {
          if (gameLog === on) return;
          gameLog = on;
          list.hidden = on;
          if (on) { dot.hidden = true; list.textContent = ''; } else render();
        },
        owns: function (t) { return !!t && root.contains(t); },
      };
    })();

    ext.room = function (r) { chat.setRoom(r); };
    ext.playing = function (on) { chat.playing(on); };
    ext.owns = chat.owns;
    ext.message = function (m) {
      if (m.type === 'moddio:chat-ui') { chat.setGameLog(m.log === true); return true; }
      if (m.type === 'moddio:chat-focus') { chat.openFromGame(); return true; }
      return false;
    };
    // Enter in the game (outside its own fields and buttons) opens the chat, as the platform's page script does on
    // modd.io: the game's frame is this page's origin, so its keys are seen here.
    ext.frameLoaded = function (win) {
      win.addEventListener('keydown', function (e) {
        if (e.key !== 'Enter' || e.repeat || e.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.defaultPrevented) return;
        var t = e.target;
        if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(t.tagName || ''))) return;
        if (!room()) return;
        e.preventDefault();
        chat.openFromGame();
      });
    };
    function room() { return join && join.room; }
  })();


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

  // A portal SDK whose init never settles (blocked, broken) must not keep the game from loading; nor a sign-in (4 s).
  settle(portal.init(), 8000).then(function () { portal.loadingStart(); }, function () {}).then(function () {
    return settle(Promise.resolve().then(ext.init).catch(function (e) { log('sign-in failed', e); }), 4000);
  }).then(start);
  function start() {
    if (cfg.followLive !== true) { frame.src = gameUrl(); return; }
    overlay.hidden = false;
    fetchLive().then(function () { frame.src = frameSrc(); }, showError);
  }
})();
