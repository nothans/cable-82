/* CABLE 82 youtube channels: one YouTube video, or whatever a YouTube
   channel has live, full screen on the dial.
   It plays through YouTube's IFrame Player API with every control of
   YouTube's hidden: the set's own keys are the only controls, its volume key
   sets the player's volume, and the channel bug and the power key work as
   on any other channel. While the player is finding its picture the tuner's
   static covers it, so a tune lands on snow and then the program, never on
   YouTube's spinner or title bar.
   A stream that drops is retried by itself: a picture that stops moving for
   STALL_MS is rebuilt, and a channel with nothing live shows the off-air
   card and looks again every RETRY_MS. The API is loaded from youtube.com
   the first time a youtube channel is tuned, so a dial without one never
   reaches YouTube.
   Loads as window.Cable82YouTube. */
(() => {
  "use strict";

  const API_URL = "https://www.youtube.com/iframe_api";
  const API_TIMEOUT_MS = 15000; // the script, and YT ready behind it
  const START_MS = 30000; // longest a tune waits for a first frame
  const STALL_MS = 30000; // a picture not playing this long is rebuilt
  const HOLD_MS = 2500; // static held after the first frame, while YouTube's own title fades
  const RETRY_MS = 60000; // off the air, or after an error worth retrying
  const CHECK_MS = 5000; // how often the watchdog looks
  const STALL_COVER_MS = 4000; // buffering longer than this goes to static

  // YouTube's player states (YT.PlayerState), named here so a page that
  // never loaded the API can still read them.
  const S = { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 };

  // What each of YouTube's error codes means on a TV, and whether a retry
  // can help: a bad or forbidden address never fixes itself.
  function errorText(code) {
    if (code === 2) return { text: "BAD YOUTUBE ADDRESS", retry: false };
    if (code === 100) return { text: "VIDEO NOT FOUND OR PRIVATE", retry: true };
    if (code === 101 || code === 150 || code === 153) return { text: "THE OWNER DOES NOT ALLOW IT TO PLAY HERE", retry: false };
    return { text: "PLAYER ERROR " + code, retry: true };
  }

  // The API, once per page. Resolves to window.YT when it is ready;
  // rejects (and forgets, so the next tune tries again) if it never comes.
  let apiPromise = null;
  function loadApi() {
    if (window.YT && window.YT.Player) return Promise.resolve(window.YT);
    if (apiPromise) return apiPromise;
    apiPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        apiPromise = null;
        reject(new Error("YOUTUBE DID NOT ANSWER"));
      }, API_TIMEOUT_MS);
      const before = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => {
        clearTimeout(timer);
        if (typeof before === "function") {
          try { before(); } catch (e) { /* not ours */ }
        }
        resolve(window.YT);
      };
      const s = document.createElement("script");
      s.src = API_URL;
      s.async = true;
      s.onerror = () => {
        clearTimeout(timer);
        apiPromise = null;
        s.remove();
        reject(new Error("YOUTUBE DID NOT ANSWER"));
      };
      document.head.appendChild(s);
    });
    return apiPromise;
  }

  // What the player is told to play: a video loops forever (a channel that
  // runs out of program goes to static, not to YouTube's end screen); a
  // channel's live stream is asked for by channel id.
  function playerSpec(channel) {
    const vars = {
      autoplay: 1,
      controls: 0,
      disablekb: 1,
      fs: 0,
      iv_load_policy: 3,
      rel: 0,
      playsinline: 1,
      cc_load_policy: 0,
      origin: location.origin,
    };
    if (channel.video) return { videoId: channel.video, playerVars: Object.assign(vars, { loop: 1, playlist: channel.video }) };
    return { videoId: "live_stream", playerVars: Object.assign(vars, { channel: channel.channel }) };
  }

  // create({ layer, soundLevel, card, cover }) -> { start(channel), stop(), applySound() }
  //   layer      the #youtube-layer element
  //   soundLevel () -> 0..1, the tuner's volume key
  //   card       the off-air card: start(channel, state, mode), stop()
  //   cover      the tuner's static: show(), hide(), counted, so every show
  //              here is matched by exactly one hide
  function create({ layer, soundLevel, card, cover }) {
    let channel = null; // the channel on the air, or null between tunes
    let player = null;
    let box = null; // the element the player replaces, inside the layer
    let covered = false;
    let carded = false;
    let timers = [];
    let watchdog = null;
    let resize = null;
    let lastGoodAt = 0; // when the picture was last seen playing
    let firstFrame = false;
    let session = 0; // bumped by every build and stop, so late callbacks from an old player are ignored
    let stallCover = null; // the timer that puts static over a long buffer

    const later = (fn, ms) => { const t = setTimeout(fn, ms); timers.push(t); return t; };
    function clearTimers() {
      for (const t of timers.splice(0)) clearTimeout(t);
    }
    function showCover() {
      if (!covered) { covered = true; cover.show(); }
    }
    function hideCover() {
      if (covered) { covered = false; cover.hide(); }
    }
    function showCard(text) {
      hideCover();
      if (carded) card.stop();
      card.start(channel, { resumeText: text }, "testcard");
      carded = true;
    }
    function hideCard() {
      if (carded) { carded = false; card.stop(); }
    }

    // fit shows the whole 16:9 picture inside the 4:3 glass, the way a
    // letterboxed broadcast did; fill crops the sides to fill the glass.
    function size() {
      const frame = layer.querySelector("iframe");
      if (!frame) return;
      if (channel && channel.fit === "fill") {
        const r = layer.getBoundingClientRect();
        const w = Math.max(r.width, (r.height * 16) / 9);
        const h = Math.max(r.height, (r.width * 9) / 16);
        Object.assign(frame.style, { width: w + "px", height: h + "px", left: (r.width - w) / 2 + "px", top: (r.height - h) / 2 + "px" });
      } else {
        Object.assign(frame.style, { width: "100%", height: "100%", left: "0", top: "0" });
      }
    }

    function applySound() {
      if (!player || typeof player.setVolume !== "function") return;
      const level = soundLevel();
      try {
        player.setVolume(Math.round(level * 100));
        if (level > 0) player.unMute();
        else player.mute();
      } catch (e) { /* the player is still loading */ }
    }

    function destroyPlayer() {
      session++;
      if (player) {
        try { player.destroy(); } catch (e) { /* gone already */ }
      }
      player = null;
      layer.textContent = "";
      box = null;
    }

    // Build a fresh player behind the static. Used for the first tune and
    // for every recovery, so a recovery is the same path as a tune.
    async function build() {
      destroyPlayer();
      const mine = session;
      showCover();
      firstFrame = false;
      lastGoodAt = Date.now();
      let YT;
      try {
        YT = await loadApi();
      } catch (e) {
        if (mine !== session) return;
        showCard("NO SIGNAL - TRYING AGAIN");
        later(() => { if (mine === session) build(); }, RETRY_MS);
        return;
      }
      if (mine !== session || !channel) return;
      box = document.createElement("div");
      layer.appendChild(box);
      const spec = playerSpec(channel);
      player = new YT.Player(box, {
        width: "100%",
        height: "100%",
        videoId: spec.videoId,
        playerVars: spec.playerVars,
        events: {
          onReady: () => {
            if (mine !== session) return;
            size();
            applySound();
            try { player.playVideo(); } catch (e) { /* the watchdog will see */ }
          },
          onStateChange: (ev) => {
            if (mine !== session) return;
            onState(ev.data, mine);
          },
          onError: (ev) => {
            if (mine !== session) return;
            const why = errorText(ev.data);
            destroyPlayer();
            const next = session;
            if (channel && channel.channel) {
              // A channel with nothing live answers with an error too: it is
              // off the air until it goes live again.
              showCard("OFF THE AIR - BACK WHEN THE CHANNEL GOES LIVE");
              later(() => { if (next === session) build(); }, RETRY_MS);
            } else {
              showCard(why.text + (why.retry ? " - TRYING AGAIN" : ""));
              if (why.retry) later(() => { if (next === session) build(); }, RETRY_MS);
            }
          },
        },
      });
      const frame = layer.querySelector("iframe");
      if (frame) {
        frame.setAttribute("tabindex", "-1");
        frame.setAttribute("allow", "autoplay; encrypted-media");
      }
      size();
      // A browser that will not start a video with sound (a desktop, not
      // the kiosk) leaves it waiting: start it silent rather than not at all.
      later(() => {
        if (mine !== session || !player || firstFrame) return;
        try {
          const st = player.getPlayerState();
          if (st === S.UNSTARTED || st === S.CUED) { player.mute(); player.playVideo(); }
        } catch (e) { /* the watchdog will see */ }
      }, 8000);
    }

    function onState(state, mine) {
      clearTimeout(stallCover);
      if (state === S.PLAYING) {
        lastGoodAt = Date.now();
        hideCard();
        if (!firstFrame) {
          firstFrame = true;
          later(() => { if (mine === session) hideCover(); }, HOLD_MS);
        } else {
          hideCover();
        }
        return;
      }
      // A stream that stops to buffer shows YouTube's spinner over a frozen
      // frame; past a moment of it, the set shows static instead, the way a
      // signal that drops out looks on a TV.
      if (state === S.BUFFERING && firstFrame) {
        stallCover = later(() => { if (mine === session) showCover(); }, STALL_COVER_MS);
      }
      if (state === S.ENDED && channel && channel.channel) {
        // The broadcast ended: off the air, and look again in a while.
        destroyPlayer();
        const next = session;
        showCard("OFF THE AIR - BACK WHEN THE CHANNEL GOES LIVE");
        later(() => { if (next === session) build(); }, RETRY_MS);
      }
    }

    // The watchdog: a picture that has not played for STALL_MS (or never
    // started within START_MS) gets a fresh player. A live stream that
    // drops and comes back is the case this exists for.
    function watch() {
      if (!channel || !player) return;
      let st = null;
      try { st = player.getPlayerState(); } catch (e) { /* not ready */ }
      if (st === S.PLAYING) {
        lastGoodAt = Date.now();
        return;
      }
      const limit = firstFrame ? STALL_MS : START_MS;
      if (Date.now() - lastGoodAt > limit) build();
    }

    function start(ch) {
      stop();
      channel = ch;
      layer.hidden = false;
      build();
      watchdog = setInterval(watch, CHECK_MS);
      if (typeof ResizeObserver === "function") {
        resize = new ResizeObserver(size);
        resize.observe(layer);
      }
    }

    function stop() {
      clearTimers();
      clearInterval(watchdog);
      watchdog = null;
      if (resize) { resize.disconnect(); resize = null; }
      destroyPlayer();
      hideCover();
      hideCard();
      channel = null;
      layer.hidden = true;
    }

    return { start, stop, applySound };
  }

  window.Cable82YouTube = { create };
})();
