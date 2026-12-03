// node --test test/server.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { createApp, listenUrls, parseArgs, displayBuild, releaseVersion } = require("../server.js");

// ---------- upstream mock (the "internet") ----------

const upstreamState = { flakyBroken: false, requests: [] };
const RSS_OK = `<?xml version="1.0"?><rss version="2.0"><channel><item><title>Upstream headline</title></item></channel></rss>`;

const upstream = http.createServer((req, res) => {
  upstreamState.requests.push(req.url);
  if (req.url === "/ok.xml") {
    res.writeHead(200, { "content-type": "application/rss+xml" });
    res.end(RSS_OK);
  } else if (req.url === "/slow.xml") {
    // never responds
  } else if (req.url === "/big.xml") {
    res.writeHead(200, { "content-type": "application/xml" });
    res.end("<rss>" + "x".repeat(100 * 1024) + "</rss>");
  } else if (req.url === "/flaky.xml") {
    if (upstreamState.flakyBroken) {
      res.writeHead(500);
      res.end("boom");
    } else {
      res.writeHead(200, { "content-type": "application/rss+xml" });
      res.end(RSS_OK);
    }
  } else if (req.url.startsWith("/yt/oembed")) {
    // YouTube's oEmbed: one known video, anything else is 404.
    if (req.url.includes(encodeURIComponent("watch?v=dQw4w9WgXcQ"))) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ title: "Saturday \u2014 Morning Live" })); // a dash the board's font lacks
    } else {
      res.writeHead(404);
      res.end("Not Found");
    }
  } else if (req.url === "/yt/@cheerlights" || req.url === "/yt/channel/UCg6VfojYE8k2cTLfA64fOTw") {
    // A channel page: the canonical link names its id, og:title its name.
    res.writeHead(200, { "content-type": "text/html" });
    res.end('<html><head><link rel="canonical" href="https://www.youtube.com/channel/UCg6VfojYE8k2cTLfA64fOTw"><meta property="og:title" content="CheerLights &amp; Friends"></head></html>');
  } else if (req.url.startsWith("/yt/")) {
    res.writeHead(404);
    res.end("Not Found");
  } else if (req.url.startsWith("/geo")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      results: [
        { name: "Boston", admin1: "Massachusetts", country: "United States", latitude: 42.36, longitude: -71.06, timezone: "America/New_York" },
        { name: "Boston", admin1: "England", country: "United Kingdom", latitude: 52.97, longitude: -0.02, timezone: "Europe/London" },
      ],
    }));
  } else if (req.url.startsWith("/wx")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      current: { temperature_2m: 71.6, weather_code: 2, wind_speed_10m: 8.3 },
      daily: { temperature_2m_max: [78.1], temperature_2m_min: [61.4], sunrise: ["2026-07-22T05:27"], sunset: ["2026-07-22T20:14"] },
    }));
  } else if (req.url.startsWith("/cheer")) {
    // ThingSpeak channel 1417 last.json shape: field1 = color, field2 = hex
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ created_at: "2026-07-26T12:00:00Z", field1: "Purple ", field2: "#800080" }));
  } else {
    res.writeHead(404);
    res.end();
  }
});

// ---------- app under test ----------

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cable82-test-"));
const configPath = path.join(tmpDir, "config.json");
let app;
let base;

// Accepts a config object (written as JSON) or a raw string (to simulate a
// corrupt file). Bumping the mtime forward makes the loader notice the change.
function writeConfig(obj, bumpSeconds) {
  fs.writeFileSync(configPath, typeof obj === "string" ? obj : JSON.stringify(obj, null, 2));
  if (bumpSeconds) {
    const t = new Date(Date.now() + bumpSeconds * 1000);
    fs.utimesSync(configPath, t, t);
  }
}

function configFor(upstreamPort, extraFeeds = []) {
  return {
    feeds: [
      { id: "ok", label: "OK", url: `http://127.0.0.1:${upstreamPort}/ok.xml` },
      { id: "slow", label: "SLOW", url: `http://127.0.0.1:${upstreamPort}/slow.xml` },
      { id: "big", label: "BIG", url: `http://127.0.0.1:${upstreamPort}/big.xml` },
      { id: "flaky", label: "FLAKY", url: `http://127.0.0.1:${upstreamPort}/flaky.xml` },
      ...extraFeeds,
    ],
  };
}

before(async () => {
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const upstreamPort = upstream.address().port;
  writeConfig(configFor(upstreamPort));
  const musicDir = path.join(tmpDir, "music");
  fs.mkdirSync(musicDir);
  for (const f of ["b-track.ogg", "a-track.mp3", "c-track.wav", "notes.txt", "cover.png"]) {
    fs.writeFileSync(path.join(musicDir, f), "x");
  }
  const channelsDir = path.join(tmpDir, "channels");
  fs.mkdirSync(path.join(channelsDir, "cartoons"), { recursive: true });
  for (const f of ["S01.E1.mp4", "S01.E10.mp4", "S01.E2.mp4", "notes.txt"]) {
    fs.writeFileSync(path.join(channelsDir, "cartoons", f), "x");
  }
  fs.writeFileSync(
    path.join(channelsDir, "cartoons", ".durations.json"),
    JSON.stringify({ "S01.E1.mp4": 31.2 })
  );
  fs.mkdirSync(path.join(channelsDir, "empty"));
  fs.mkdirSync(path.join(channelsDir, "spots"));
  for (const f of ["ad-1.mp4", "ad-2.mp4"]) fs.writeFileSync(path.join(channelsDir, "spots", f), "x");
  fs.writeFileSync(path.join(channelsDir, "spots", ".durations.json"), JSON.stringify({ "ad-1.mp4": 30 }));
  // A pretend drive: a channels folder somewhere else entirely, the way a USB
  // stick or a NAS mount looks to the server. The scan stays off so the
  // machine running the tests can never contribute a real one.
  const usbDir = path.join(tmpDir, "usb");
  fs.mkdirSync(path.join(usbDir, "channels", "Beavis and Butthead"), { recursive: true });
  for (const f of ["BB01.mp4", "BB02.mp4"]) {
    fs.writeFileSync(path.join(usbDir, "channels", "Beavis and Butthead", f), "usbvideo");
  }
  // Same name on both: the built-in folder must win.
  fs.mkdirSync(path.join(usbDir, "channels", "cartoons"), { recursive: true });
  fs.writeFileSync(path.join(usbDir, "channels", "cartoons", "IMPOSTOR.mp4"), "x");

  app = createApp({
    configPath,
    musicDir,
    channelsDir,
    mediaDirs: [usbDir],
    mediaScanDirs: [], // never the test machine's own drives
    upstreamTimeoutMs: 400,
    maxFeedBytes: 64 * 1024,
    weatherApiBase: `http://127.0.0.1:${upstreamPort}/wx`,
    geocodeApiBase: `http://127.0.0.1:${upstreamPort}/geo`,
    cheerlightsApiBase: `http://127.0.0.1:${upstreamPort}/cheer`,
    youtubeBase: `http://127.0.0.1:${upstreamPort}/yt`,
  });
  await new Promise((r) => app.listen(0, "127.0.0.1", r));
  base = "http://127.0.0.1:" + app.address().port;
});

after(() => {
  app.close();
  upstream.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ---------- static serving ----------

test("serves index.html at /", async () => {
  const r = await fetch(base + "/");
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type"), /text\/html/);
  assert.match(await r.text(), /CABLE 82/);
});

test("pages forbid the camera and microphone to themselves and their frames", async () => {
  for (const p of ["/", "/config", "/remote-control"]) {
    const r = await fetch(base + p);
    assert.equal(r.headers.get("permissions-policy"), "camera=(), microphone=(), display-capture=()", p);
  }
  const css = await fetch(base + "/style.css");
  assert.equal(css.headers.get("permissions-policy"), null, "only pages carry it");
});

test("serves the remote at /remote-control", async () => {
  const r = await fetch(base + "/remote-control");
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type"), /text\/html/);
  const html = await r.text();
  assert.match(html, /Remote Control/);
  for (const cmd of ["down", "volume", "power", "up"]) assert.match(html, new RegExp('data-cmd="' + cmd + '"'));
});

test("the remote is installable: a manifest, icons drawn from the one SVG, a worker on its own scope", async () => {
  const r = await fetch(base + "/remote-control.webmanifest");
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type"), /application\/manifest\+json/);
  const m = await r.json();
  assert.equal(m.display, "standalone");
  assert.equal(m.start_url, "remote-control");
  assert.equal(m.scope, "remote-control"); // never the display or the control room
  assert.ok(m.icons.some((i) => i.src === "favicon.svg" && i.type === "image/svg+xml"), "the SVG is the icon");
  assert.ok(m.icons.some((i) => i.purpose === "maskable"), "an adaptive-icon variant");
  for (const i of m.icons) {
    const ir = await fetch(base + "/" + i.src);
    assert.equal(ir.status, 200, i.src);
    assert.equal(ir.headers.get("content-type"), i.type, i.src);
    if (i.type === "image/png") {
      // The PNG header agrees with the size the manifest claims.
      const b = Buffer.from(await ir.arrayBuffer());
      assert.equal(b.readUInt32BE(16) + "x" + b.readUInt32BE(20), i.sizes, i.src);
    }
  }
  const html = await (await fetch(base + "/remote-control")).text();
  assert.match(html, /<link rel="manifest" href="remote-control.webmanifest">/);
  assert.match(html, /apple-mobile-web-app-capable/);
  assert.match(html, /id="install" hidden/); // offered only when the browser says it can
  const js = await (await fetch(base + "/remote-control.js")).text();
  assert.match(js, /register\("remote-sw.js", \{ scope: "remote-control" \}\)/);
  const sw = await fetch(base + "/remote-sw.js");
  assert.equal(sw.status, 200);
  assert.match(sw.headers.get("content-type"), /javascript/);
  const swText = await sw.text();
  assert.match(swText, /startsWith\("\/api\/"\)\) return/); // the tuner bus is never cached
  assert.doesNotMatch(swText, /index\.html|config\.html|app\.js/); // the display is not its business
});

test("serves css with the right mime type", async () => {
  const r = await fetch(base + "/style.css");
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type"), /text\/css/);
});

// fetch() normalizes ../ away client-side, so send raw paths.
function rawGet(rawPath) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: app.address().port, path: rawPath, method: "GET" },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      }
    );
    req.on("error", reject);
    req.end();
  });
}

test("rejects parent traversal", async () => {
  // The URL parser normalizes dot segments (plain AND percent-encoded)
  // and clamps them at the root, so those resolve to in-root paths that
  // either exist (200, harmless) or miss (404). Backslash segments skip
  // that normalization and must be rejected by the server's own checks.
  // On win32 the backslash segment resolves out of root and the prefix
  // check 403s; on POSIX a backslash is a literal filename char, so the
  // lookup misses in-root (404). Both are safe; assert no content leaks.
  for (const p of ["/..%5C..%5Cserver.js", "/fonts%5C..%5C..%5Cconfig.js"]) {
    const code = await rawGet(p);
    assert.ok([403, 404].includes(code), p + " must not serve, got " + code);
  }
  // Dot segments can never reach above the root: both of these would hit
  // workspace files if traversal worked, and both must miss in-root.
  assert.equal(await rawGet("/../../../CLAUDE.md"), 404);
  assert.equal(await rawGet("/%2e%2e/%2e%2e/CLAUDE.md"), 404);
});

test("rejects dotfile paths", async () => {
  for (const p of ["/.meta/session.md", "/.git/config", "/test/../.git/HEAD"]) {
    const r = await fetch(base + p);
    assert.equal(r.status, 403, p);
  }
});

// ---------- feed proxy ----------

test("proxies a configured feed id", async () => {
  const r = await fetch(base + "/api/feed/ok");
  assert.equal(r.status, 200);
  assert.match(await r.text(), /<rss/);
});

test("unknown feed id is 404", async () => {
  const r = await fetch(base + "/api/feed/nope");
  assert.equal(r.status, 404);
});

test("no URL parameter is accepted anywhere (SSRF)", async () => {
  const before = upstreamState.requests.length;
  const r1 = await fetch(base + "/api/feed/ok?url=http://127.0.0.1:1/evil");
  assert.equal(r1.status, 200); // query ignored, configured URL fetched
  const r2 = await fetch(base + "/api/feed/" + encodeURIComponent("http://evil.example"));
  assert.equal(r2.status, 404); // a URL is not a feed id
  const seen = upstreamState.requests.slice(before);
  assert.ok(seen.every((u) => u === "/ok.xml"), "upstream saw only configured paths: " + seen);
});

test("upstream timeout becomes 502 when no cache exists", async () => {
  const r = await fetch(base + "/api/feed/slow");
  assert.equal(r.status, 502);
});

test("oversized feed is rejected, not served", async () => {
  const r = await fetch(base + "/api/feed/big");
  assert.equal(r.status, 502);
});

test("last-good copy is served when upstream breaks", async () => {
  upstreamState.flakyBroken = false;
  const r1 = await fetch(base + "/api/feed/flaky");
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("x-cable82-stale"), null);
  upstreamState.flakyBroken = true;
  const r2 = await fetch(base + "/api/feed/flaky");
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get("x-cable82-stale"), "1");
  assert.match(await r2.text(), /Upstream headline/);
});

// ---------- config lifecycle ----------

test("config change is picked up without a restart", async () => {
  const upstreamPort = upstream.address().port;
  const r1 = await fetch(base + "/api/feed/added");
  assert.equal(r1.status, 404);
  writeConfig(
    configFor(upstreamPort, [{ id: "added", label: "ADDED", url: `http://127.0.0.1:${upstreamPort}/ok.xml` }]),
    2
  );
  const r2 = await fetch(base + "/api/feed/added");
  assert.equal(r2.status, 200);
});

test("broken config keeps last good config on the air", async () => {
  const upstreamPort = upstream.address().port;
  writeConfig("{ this is not valid json", 4);
  const r1 = await fetch(base + "/");
  assert.equal(r1.status, 200); // static never depends on config
  const r2 = await fetch(base + "/api/feed/ok");
  assert.equal(r2.status, 200); // last good config still serving
  writeConfig(configFor(upstreamPort), 6); // restore
  const r3 = await fetch(base + "/api/feed/ok");
  assert.equal(r3.status, 200);
});

// ---------- config API (control room) ----------

test("GET /api/config returns the current config and a version", async () => {
  const r = await fetch(base + "/api/config");
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type"), /application\/json/);
  const j = await r.json();
  assert.ok(j.version, "has a version token");
  assert.ok(Array.isArray(j.config.feeds), "has feeds");
  assert.ok(j.config.feeds.some((f) => f.id === "ok"), "includes the ok feed");
});

test("POST /api/config without the guard header is refused (CSRF)", async () => {
  const before = await (await fetch(base + "/api/config")).json();
  const r = await fetch(base + "/api/config", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ channelName: "DRIVE-BY", feeds: [] }),
  });
  assert.equal(r.status, 403);
  const after = await (await fetch(base + "/api/config")).json();
  assert.equal(after.config.channelName, before.config.channelName, "config unchanged");
});

test("POST /api/config with invalid JSON is 400", async () => {
  const r = await fetch(base + "/api/config", {
    method: "POST",
    headers: { "content-type": "application/json", "x-cable82-config": "1" },
    body: "definitely not json",
  });
  assert.equal(r.status, 400);
});

test("POST /api/config validates, writes, and is reflected", async () => {
  const upstreamPort = upstream.address().port;
  const next = configFor(upstreamPort);
  next.channelName = "TEST CHANNEL";
  next.crawl = { flag: "WIRE", feeds: ["ok"] };
  next.crtMode = true;
  next.crtInkText = true;
  next.textScale = 1.25;
  next.overscanX = 10;
  next.overscanY = 5;
  const r = await fetch(base + "/api/config", {
    method: "POST",
    headers: { "content-type": "application/json", "x-cable82-config": "1" },
    body: JSON.stringify(next),
  });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.ok, true);
  assert.equal(j.config.channelName, "TEST CHANNEL");
  assert.equal(j.config.crawl.flag, "WIRE");
  assert.equal(j.config.crtMode, true);
  assert.equal(j.config.crtInkText, true);
  assert.equal(j.config.textScale, 1.25);
  assert.equal(j.config.overscanX, 10);
  assert.equal(j.config.overscanY, 5);
  // Reflected on a fresh GET and the feed proxy still serves the kept feeds.
  const g = await (await fetch(base + "/api/config")).json();
  assert.equal(g.config.channelName, "TEST CHANNEL");
  assert.equal((await fetch(base + "/api/feed/ok")).status, 200);
});

// ---------- weather + geocode ----------

test("GET /api/geocode returns normalized matches", async () => {
  const r = await fetch(base + "/api/geocode?q=Boston");
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.results.length, 2);
  assert.equal(j.results[0].name, "Boston");
  assert.equal(j.results[0].admin1, "Massachusetts");
  assert.equal(j.results[0].timezone, "America/New_York");
});

test("GET /api/geocode without a query is 400", async () => {
  assert.equal((await fetch(base + "/api/geocode")).status, 400);
});

test("GET /api/weather is 503 when no location is configured", async () => {
  const upstreamPort = upstream.address().port;
  writeConfig(configFor(upstreamPort), 8); // no weather.location
  assert.equal((await fetch(base + "/api/weather")).status, 503);
});

test("POST /api/config with a stale version header is refused (409)", async () => {
  const g = await (await fetch(base + "/api/config")).json();
  const stale = await fetch(base + "/api/config", {
    method: "POST",
    headers: { "content-type": "application/json", "x-cable82-config": "1", "x-cable82-config-version": "0:stale" },
    body: JSON.stringify(g.config),
  });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).conflict, true);
  // With the version it actually loaded, the save goes through.
  const fresh = await fetch(base + "/api/config", {
    method: "POST",
    headers: { "content-type": "application/json", "x-cable82-config": "1", "x-cable82-config-version": g.version },
    body: JSON.stringify(g.config),
  });
  assert.equal(fresh.status, 200);
});

// ---------- cheerlights ----------

test("GET /api/cheerlights returns the normalized color when enabled", async () => {
  const upstreamPort = upstream.address().port;
  const cfg = configFor(upstreamPort);
  cfg.cheerlights = { enabled: true, template: "THE WORLD IS SET TO {COLOR}" };
  writeConfig(cfg, 8);
  const r = await fetch(base + "/api/cheerlights");
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.deepEqual(j, { color: "purple" }); // trimmed + lowercased; the name is all the crawl uses
});

test("GET /api/cheerlights is 503 when disabled", async () => {
  const upstreamPort = upstream.address().port;
  const cfg = configFor(upstreamPort);
  cfg.cheerlights = { enabled: false };
  writeConfig(cfg, 8);
  assert.equal((await fetch(base + "/api/cheerlights")).status, 503);
});

test("GET /api/music lists only audio files, sorted", async () => {
  const r = await fetch(base + "/api/music");
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.deepEqual(j.tracks.map((t) => t.file), ["a-track.mp3", "b-track.ogg", "c-track.wav"]);
  assert.ok(j.tracks[0].url.startsWith("music/"), "url points into the music folder");
});

test("a channels folder on another drive joins the same pool", async () => {
  const j = await (await fetch(base + "/api/channels")).json();
  const names = j.folders.map((f) => f.folder);
  assert.ok(names.includes("Beavis and Butthead"), "the drive's folder is listed");
  const bb = j.folders.find((f) => f.folder === "Beavis and Butthead");
  assert.equal(bb.files, 2);
  assert.equal(bb.volume, "usb", "and it says which volume it came from");
  const local = j.folders.find((f) => f.folder === "cartoons");
  assert.equal(local.volume, "", "a folder on the card has no volume label");
  assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b, "en")), "the pool is one sorted list");
});

test("a folder name that exists on both roots resolves to the built-in one", async () => {
  const j = await (await fetch(base + "/api/channels")).json();
  assert.equal(j.folders.filter((f) => f.folder === "cartoons").length, 1, "listed once, not twice");
  const cartoons = j.folders.find((f) => f.folder === "cartoons");
  assert.equal(cartoons.volume, "");
  assert.equal(cartoons.files, 3, "the card's three files, not the drive's impostor");
});

test("video on another drive streams, ranges and all", async () => {
  const url = base + "/channels/" + encodeURIComponent("Beavis and Butthead") + "/BB01.mp4";
  const whole = await fetch(url);
  assert.equal(whole.status, 200);
  assert.equal(await whole.text(), "usbvideo");
  const part = await fetch(url, { headers: { range: "bytes=0-2" } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get("content-range"), "bytes 0-2/8");
  assert.equal(await part.text(), "usb");
});

test("a folder name cannot climb out of the drive it lives on", async () => {
  for (const bad of ["..", "../usb", "/etc/passwd", ".hidden"]) {
    const r = await fetch(base + "/api/channels/durations", {
      method: "POST",
      headers: { "content-type": "application/json", "x-cable82-config": "1" },
      body: JSON.stringify({ folder: bad, durations: {} }),
    });
    assert.equal(r.status, 400, bad + " is refused");
  }
  // and a dotfile inside a real folder on the drive is not served
  const dot = await fetch(base + "/channels/" + encodeURIComponent("Beavis and Butthead") + "/.durations.json");
  assert.equal(dot.status, 403);
});

test("durations posted for a drive's folder are cached on that drive", async () => {
  const r = await fetch(base + "/api/channels/durations", {
    method: "POST",
    headers: { "content-type": "application/json", "x-cable82-config": "1" },
    body: JSON.stringify({ folder: "Beavis and Butthead", durations: { "BB01.mp4": 1412.5 } }),
  });
  assert.equal(r.status, 200);
  const j = await (await fetch(base + "/api/channels")).json();
  const bb = j.folders.find((f) => f.folder === "Beavis and Butthead");
  assert.equal(bb.probed, 1);
  assert.equal(bb.seconds, 1413, "and it counts toward that folder's running time");
});

test("a plugged-in drive is only listed when it carries a channels folder", async () => {
  // Every mount point is a directory, so the rule has to be the channels
  // folder itself: otherwise plugging in a drive would offer Taxes and
  // Photos 2019 as channels.
  const mediaRoot = path.join(tmpDir, "media");
  const bare = path.join(mediaRoot, "HOLIDAY SNAPS");
  fs.mkdirSync(path.join(bare, "Photos 2019"), { recursive: true });
  fs.mkdirSync(path.join(bare, "Taxes"), { recursive: true });
  const stocked = path.join(mediaRoot, "USB DISK");
  fs.mkdirSync(path.join(stocked, "channels", "Beavis and Butthead"), { recursive: true });
  fs.writeFileSync(path.join(stocked, "channels", "Beavis and Butthead", "BB01.mp4"), "x");

  const app2 = createApp({
    configPath,
    channelsDir: path.join(tmpDir, "channels"),
    mediaScanDirs: [mediaRoot],
  });
  await new Promise((r) => app2.listen(0, "127.0.0.1", r));
  const base2 = "http://127.0.0.1:" + app2.address().port;
  try {
    const names = (await (await fetch(base2 + "/api/channels")).json()).folders.map((f) => f.folder);
    assert.ok(names.includes("Beavis and Butthead"), "the drive that carries channels is in");
    assert.ok(!names.includes("Photos 2019"), "the drive that does not is left alone");
    assert.ok(!names.includes("Taxes"));
    assert.ok(!names.includes("HOLIDAY SNAPS"), "and the mount point is not itself a channel");
  } finally {
    app2.close();
  }
});

test("GET /api/system says what the machine is and whether it can be powered", async () => {
  const j = await (await fetch(base + "/api/system")).json();
  assert.equal(typeof j.pi, "boolean");
  assert.equal(typeof j.power, "boolean");
  assert.ok(j.model === null || typeof j.model === "string");
  // The test app has no power runner, and the machine running the tests is
  // not a Pi, so the control room would not offer the buttons.
  assert.equal(j.power, false);
});

test("POST /api/system refuses without the header, on a bad command, and on a machine that cannot", async () => {
  const noHeader = await fetch(base + "/api/system", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cmd: "restart" }),
  });
  assert.equal(noHeader.status, 403, "a cross-site page cannot reach it");

  const badCmd = await fetch(base + "/api/system", {
    method: "POST",
    headers: { "content-type": "application/json", "x-cable82-config": "1" },
    body: JSON.stringify({ cmd: "explode" }),
  });
  assert.equal(badCmd.status, 400);

  const notAllowed = await fetch(base + "/api/system", {
    method: "POST",
    headers: { "content-type": "application/json", "x-cable82-config": "1" },
    body: JSON.stringify({ cmd: "shutdown" }),
  });
  assert.equal(notAllowed.status, 403, "no passwordless sudo, no power");
});

test("a restart stops the station and flushes the disks before handing over", async () => {
  // The runner stands in for sudo so the test can watch the sequence without
  // rebooting the machine running it.
  const ran = [];
  const app2 = createApp({
    configPath,
    channelsDir: path.join(tmpDir, "channels"),
    mediaScanDirs: [],
    powerRun: (args) => ran.push(args.join(" ")),
  });
  await new Promise((r) => app2.listen(0, "127.0.0.1", r));
  const base2 = "http://127.0.0.1:" + app2.address().port;
  try {
    assert.equal((await (await fetch(base2 + "/api/system")).json()).power, true);
    for (const [cmd, last] of [["restart", "systemctl reboot"], ["shutdown", "systemctl poweroff"]]) {
      ran.length = 0;
      const r = await fetch(base2 + "/api/system", {
        method: "POST",
        headers: { "content-type": "application/json", "x-cable82-config": "1" },
        body: JSON.stringify({ cmd }),
      });
      assert.equal(r.status, 200);
      assert.deepEqual(await r.json(), { ok: true, cmd }, "it answers before it acts");
      await new Promise((r2) => setTimeout(r2, 700));
      // Never "systemctl stop cable82" first: that kills this very process
      // before the next step, which is how 1.0.1's Restart left the Pi up
      // with the channel stopped.
      assert.deepEqual(ran, ["sync", last], cmd + " flushes, then hands over to systemd");
    }
  } finally {
    app2.close();
  }
});

// ---------- titles inside the files ----------

// A minimal MP4 built by hand: ftyp, then moov holding udta/meta/ilst/©nam,
// the way ffmpeg -metadata title= writes it. Enough structure for the reader
// and nothing a decoder would want.
function atom(type, ...bodies) {
  const body = Buffer.concat(bodies.map((b) => (Buffer.isBuffer(b) ? b : Buffer.from(b, "latin1"))));
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length + 8, 0);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, body]);
}
function itunesMp4(title) {
  const data = atom("data", Buffer.from([0, 0, 0, 1, 0, 0, 0, 0]), Buffer.from(title, "utf8"));
  const nam = atom("\xa9nam", data);
  const hdlr = atom("hdlr", Buffer.alloc(24));
  const meta = atom("meta", Buffer.alloc(4), hdlr, atom("ilst", nam)); // full box: 4 bytes of version/flags first
  const moov = atom("moov", atom("mvhd", Buffer.alloc(100)), atom("udta", meta));
  return Buffer.concat([atom("ftyp", "isom", Buffer.alloc(8)), atom("mdat", Buffer.alloc(64)), moov]);
}

test("readMp4Title finds an iTunes-style title, and answers null for everything else", () => {
  const { readMp4Title, titleFromMoov } = require("../media-meta.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cable82-mp4-"));
  const good = path.join(dir, "titled.mp4");
  fs.writeFileSync(good, itunesMp4("Give Blood"));
  assert.equal(readMp4Title(good), "Give Blood");
  const untitled = path.join(dir, "plain.mp4");
  fs.writeFileSync(untitled, Buffer.concat([atom("ftyp", "isom", Buffer.alloc(8)), atom("moov", atom("mvhd", Buffer.alloc(100)))]));
  assert.equal(readMp4Title(untitled), null);
  const notMp4 = path.join(dir, "notes.mp4");
  fs.writeFileSync(notMp4, "this is not a video");
  assert.equal(readMp4Title(notMp4), null);
  assert.equal(readMp4Title(path.join(dir, "missing.mp4")), null);
  // 3GPP titl, and a QuickTime keys title
  const moovTitl = Buffer.concat([atom("udta", atom("titl", Buffer.from([0, 0, 0, 0, 0x15, 0xc7]), "Old Phone Clip\0"))]);
  assert.equal(titleFromMoov(moovTitl), "Old Phone Clip");
  const key = "com.apple.quicktime.title";
  const keys = atom("keys", Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]), atom("mdta", key));
  const item = atom("\0\0\0\x01", atom("data", Buffer.from([0, 0, 0, 1, 0, 0, 0, 0]), "Camera Roll"));
  const qt = atom("meta", atom("hdlr", Buffer.alloc(24)), keys, atom("ilst", item)); // QuickTime: no version/flags
  assert.equal(titleFromMoov(qt), "Camera Roll");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a channel set to metadata titles gets them in its listing, cached beside the videos", async () => {
  const upstreamPort = upstream.address().port;
  const dir = path.join(tmpDir, "channels", "titled");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "BBDVD0102.mp4"), itunesMp4("Give Blood"));
  fs.writeFileSync(path.join(dir, "BBDVD0103.mp4"), Buffer.concat([atom("ftyp", "isom", Buffer.alloc(8)), atom("moov", atom("mvhd", Buffer.alloc(100)))]));
  writeConfig(
    Object.assign(configFor(upstreamPort), {
      channels: [
        { number: 82, type: "bulletin" },
        { number: 5, type: "video", folder: "titled", titles: "metadata" },
        { number: 6, type: "video", folder: "titled" },
      ],
    }),
    14
  );
  const j = await (await fetch(base + "/api/channels")).json();
  const five = j.channels.find((c) => c.number === 5);
  assert.deepEqual(five.files.map((f) => f.title), ["Give Blood", null], "a title where there is one, null where there is not");
  const six = j.channels.find((c) => c.number === 6);
  assert.ok(!("title" in six.files[0]), "a channel on file names is not made to read anything");
  const cache = JSON.parse(fs.readFileSync(path.join(dir, ".titles.json"), "utf8"));
  assert.deepEqual(cache, { "BBDVD0102.mp4": "Give Blood", "BBDVD0103.mp4": null });
  writeConfig(configFor(upstreamPort), 16);
});

test("the schema keeps a channel's titles setting and gives a fixed name the channel's own", () => {
  const { validateConfig } = require("../config-schema.js");
  const r = validateConfig({
    channels: [
      { number: 3, type: "video", folder: "spots", titles: "fixed", title: "Commercials" },
      { number: 4, type: "video", folder: "spots", name: "LATE NIGHT", titles: "fixed" },
      { number: 5, type: "video", folder: "spots", titles: "metadata" },
      { number: 6, type: "video", folder: "spots", titles: "nonsense" },
    ],
  });
  const by = Object.fromEntries(r.cfg.channels.map((c) => [c.number, c]));
  assert.equal(by[3].titles, "fixed");
  assert.equal(by[3].title, "Commercials");
  assert.equal(by[4].title, "LATE NIGHT", "an empty fixed name is the channel's name");
  assert.equal(by[5].titles, "metadata");
  assert.ok(!("title" in by[5]));
  assert.equal(by[6].titles, "filename");
});

// ---------- a broken config.json, told rather than hidden ----------

test("a broken config.json while running is reported as a warning, with the line and column", async () => {
  const upstreamPort = upstream.address().port;
  writeConfig('{\n  "channelName": "OOPS",\n  "tagline": ,\n}', 18);
  const r = await fetch(base + "/api/config");
  assert.equal(r.status, 200, "the last good config is still served");
  const j = await r.json();
  assert.match(j.warning, /config\.json could not be read/);
  assert.match(j.warning, /line 3, column \d+/);
  assert.match(j.warning, /Save from here/);
  writeConfig(configFor(upstreamPort), 20);
  const back = await (await fetch(base + "/api/config")).json();
  assert.equal(back.warning, undefined, "fixed on disk: the warning goes");
});

test("a hand edit the schema overrides is named when the room loads, and a save writes one folder as `folder`", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cable82-handedit-"));
  const cfgPath = path.join(dir, "config.json");
  // A file saved with `folders: [one]`, then `folder` edited by hand.
  fs.writeFileSync(cfgPath, JSON.stringify({ channels: [{ number: 2, type: "video", folder: "Edited", folders: ["Saved"] }] }));
  const app2 = createApp({ configPath: cfgPath, mediaScanDirs: [] });
  await new Promise((r) => app2.listen(0, "127.0.0.1", r));
  const base2 = "http://127.0.0.1:" + app2.address().port;
  try {
    const j = await (await fetch(base2 + "/api/config")).json();
    assert.equal(j.config.channels.find((c) => c.number === 2).folder, "Saved");
    assert.ok(j.warnings && j.warnings.some((w) => w.includes('"Edited"') && w.includes('"Saved"')), JSON.stringify(j.warnings));
    const save = await fetch(base2 + "/api/config", {
      method: "POST",
      headers: { "content-type": "application/json", "x-cable82-config": "1", "x-cable82-config-version": j.version },
      body: JSON.stringify(j.config),
    });
    assert.equal(save.status, 200);
    const onDisk = JSON.parse(fs.readFileSync(cfgPath, "utf8")).channels.find((c) => c.number === 2);
    assert.equal(onDisk.folder, "Saved");
    assert.equal("folders" in onDisk, false, "one folder is saved as `folder` alone, so the next hand edit takes");
    const after = await (await fetch(base2 + "/api/config")).json();
    assert.equal(after.warnings, undefined, "nothing left to say");
  } finally {
    app2.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a broken config.json at first start answers 500 with the reason, not a bare error", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cable82-broken-"));
  const cfgPath = path.join(dir, "config.json");
  fs.writeFileSync(cfgPath, "{ this is not json");
  const app2 = createApp({ configPath: cfgPath, mediaScanDirs: [] });
  await new Promise((r) => app2.listen(0, "127.0.0.1", r));
  const base2 = "http://127.0.0.1:" + app2.address().port;
  try {
    const r = await fetch(base2 + "/api/config");
    assert.equal(r.status, 500);
    const j = await r.json();
    assert.equal(j.ok, false);
    assert.match(j.error, /config\.json could not be read: .*line 1, column 3/);
    // and a Save from the control room writes a good file over it
    const save = await fetch(base2 + "/api/config", {
      method: "POST",
      headers: { "content-type": "application/json", "x-cable82-config": "1" },
      body: JSON.stringify({ channelName: "REPAIRED" }),
    });
    assert.equal(save.status, 200);
    const after = await (await fetch(base2 + "/api/config")).json();
    assert.equal(after.config.channelName, "REPAIRED");
    assert.equal(after.warning, undefined);
  } finally {
    app2.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- vitals ----------

test("GET /api/vitals reports the host, uptime, load, memory, disks, and listeners", async () => {
  const r = await fetch(base + "/api/vitals");
  assert.equal(r.status, 200);
  const v = await r.json();
  assert.equal(typeof v.host.name, "string");
  assert.equal(typeof v.host.pi, "boolean");
  assert.equal(v.host.node, process.versions.node);
  assert.ok(v.uptimeSec > 0);
  assert.ok(v.station.uptimeSec >= 0);
  assert.equal(v.load.length, 3);
  assert.ok(v.memory.totalBytes > v.memory.freeBytes);
  assert.ok(v.memory.usedPercent >= 0 && v.memory.usedPercent <= 100);
  assert.ok(v.cpu.count >= 1);
  assert.ok(v.cpu.temperatureC === null || typeof v.cpu.temperatureC === "number");
  assert.ok(v.cpu.throttled === null || typeof v.cpu.throttled === "object");
  assert.ok(Array.isArray(v.disks));
  for (const d of v.disks) assert.ok(d.totalBytes >= d.freeBytes && typeof d.label === "string");
  assert.equal(typeof v.listeners, "number");
  assert.match(v.at, /^\d{4}-\d{2}-\d{2}T/);
});

test("GET /api/version reports the release, the build, and the repo", async () => {
  const r = await fetch(base + "/api/version");
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.match(j.build, /^[0-9a-f]{12}$/);
  assert.equal(j.repo, "https://github.com/nothans/cable-82");
  // Either a real checkout (a describe string, with `release` set only when it
  // sits exactly on a tag) or no checkout at all, which is what a zip download
  // looks like. Never a guess.
  if (j.version === null) assert.equal(j.release, null);
  else assert.equal(typeof j.version, "string");
  if (j.release !== null) assert.match(j.release, /^v\d+\.\d+\.\d+$/);
});

test("releaseVersion only answers for a checkout of this project", () => {
  // Git searches upwards, so a copy vendored inside a parent repo would
  // otherwise report that repo's tags as CABLE 82's release. This holds either
  // way: a real checkout of the project answers, anything else says nothing.
  const projectRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const v = releaseVersion();
  let top = null;
  try {
    top = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: projectRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch (e) {
    /* not a checkout at all */
  }
  const ownCheckout =
    top !== null && path.resolve(top).toLowerCase() === path.resolve(projectRoot).toLowerCase();
  if (ownCheckout) assert.equal(typeof v, "string", "a checkout of the project names its version");
  else assert.equal(v, null, "a vendored or unpacked copy claims no version");
});

test("GET /api/weather returns normalized current conditions", async () => {
  const upstreamPort = upstream.address().port;
  const cfg = configFor(upstreamPort);
  cfg.weather = {
    location: { name: "Boston, MA", latitude: 42.36, longitude: -71.06, timezone: "America/New_York" },
    tempUnit: "F",
    windUnit: "mph",
  };
  writeConfig(cfg, 10);
  const r = await fetch(base + "/api/weather");
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.name, "Boston, MA");
  assert.equal(j.tempNow, 72); // 71.6 rounded
  assert.equal(j.tempUnit, "F");
  assert.equal(j.condition, "PARTLY CLOUDY"); // code 2
  assert.equal(j.tempHi, 78);
  assert.equal(j.tempLo, 61);
  assert.equal(j.wind, 8); // 8.3 rounded, in the unit the config picked
  assert.equal(j.windUnit, "MPH");
  assert.equal(j.sunrise, "2026-07-22T05:27");
});

test("the wind unit follows the config", async () => {
  const upstreamPort = upstream.address().port;
  const cfg = configFor(upstreamPort);
  cfg.weather = { location: { latitude: 42.36, longitude: -71.06 }, tempUnit: "C", windUnit: "kmh" };
  writeConfig(cfg, 11);
  const j = await (await fetch(base + "/api/weather")).json();
  assert.equal(j.windUnit, "KM/H");
  assert.equal(j.tempUnit, "C");
  assert.ok(upstreamState.requests.some((u) => u.includes("wind_speed_unit=kmh")), "asked upstream for km/h");
});

test("parseArgs reads every flag and refuses a flag without its value", () => {
  const ok = parseArgs(["--port", "2000", "--media", "/mnt/nas", "--media", "D:\\library", "--chaos"]);
  assert.equal(ok.error, null);
  assert.equal(ok.port, 2000);
  assert.deepEqual(ok.mediaDirs, ["/mnt/nas", "D:\\library"]);
  assert.equal(ok.chaos, true);
  assert.equal(ok.mock, true, "--chaos implies --mock");
  assert.deepEqual(parseArgs([]), { mock: false, chaos: false, port: null, mediaDirs: [], error: null });
  // A flag that needs a value and does not get one used to push undefined,
  // which surfaced hours later as a 400 on every channels request.
  assert.match(parseArgs(["--media"]).error, /--media needs a value/);
  assert.match(parseArgs(["--media", "--mock"]).error, /--media needs a value/);
  assert.match(parseArgs(["--port"]).error, /--port needs a value/);
  assert.match(parseArgs(["--port", "abc"]).error, /--port needs a number/);
  assert.match(parseArgs(["--port", "70000"]).error, /--port needs a number/);
  assert.match(parseArgs(["--loud"]).error, /unknown option --loud/);
  assert.equal(parseArgs(["--help"]).help, true);
});

test("listenUrls leads with localhost and lists every LAN IPv4 address", () => {
  const urls = listenUrls(1982);
  assert.equal(urls[0], "http://localhost:1982");
  const lan = Object.values(os.networkInterfaces()).flat()
    .filter((a) => !a.internal && (a.family === "IPv4" || a.family === 4))
    .map((a) => "http://" + a.address + ":1982");
  assert.deepEqual(urls.slice(1), lan);
  for (const u of urls) assert.equal(new URL(u).port, "1982");
});

// ---------- channels, the dial, and the tuner bus ----------

test("GET /api/config synthesizes the out-of-the-box dial for a legacy config", async () => {
  const r = await fetch(base + "/api/config");
  const j = await r.json();
  // A config from before the guide existed still gets one: the guide on 0 and
  // the board on 82 are what a system has before anyone adds a channel.
  assert.equal(j.config.channels.length, 2);
  assert.equal(j.config.channels[0].number, 0);
  assert.equal(j.config.channels[0].type, "guide");
  assert.equal(j.config.channels[0].name, "CABLEVUE");
  assert.equal(j.config.channels[1].number, 82);
  assert.equal(j.config.channels[1].type, "bulletin");
  // and the preview channel's own settings come with it
  assert.equal(j.config.preview.name, "CABLEVUE");
  assert.equal(j.config.preview.slots, 3);
  assert.equal(j.config.preview.background, "blue");
  assert.ok(j.config.preview.tagline.length > 0);
  assert.equal(j.config.tuner.wrap, true);
  assert.equal(j.config.tuner.cut, "static");
  assert.equal(j.config.tuner.shutdownPresses, 10);
});

test("schema holds the presses that shut the machine down between 5 and 20, and 0 is off", () => {
  const { validateConfig } = require("../config-schema.js");
  const presses = (v) => validateConfig({ tuner: { shutdownPresses: v } }).cfg.tuner.shutdownPresses;
  assert.equal(validateConfig({}).cfg.tuner.shutdownPresses, 10);
  assert.equal(presses(0), 0);
  assert.equal(presses(false), 0);
  assert.equal(presses(2), 5, "never so few that a double press could be mistaken for it");
  assert.equal(presses(7), 7);
  assert.equal(presses(99), 20);
  assert.equal(presses("many"), 10);
  assert.equal(presses(null), 10);
});

test("schema fills, clamps, and guards the faux CRT block", () => {
  const { validateConfig, DEFAULT_CONFIG } = require("../config-schema.js");
  const fresh = validateConfig({}).cfg;
  assert.deepEqual(fresh.fauxCrt, DEFAULT_CONFIG.fauxCrt, "defaults, off");
  assert.equal(fresh.fauxCrt.on, false);
  const wild = validateConfig({ fauxCrt: { on: true, set: "spaceship", curve: 99, noise: -3, wave: "7", flicker: 2.6, mask: "yes", reflection: true } });
  assert.equal(wild.cfg.fauxCrt.on, true);
  assert.equal(wild.cfg.fauxCrt.set, "console", "an unknown set falls back");
  assert.equal(wild.cfg.fauxCrt.curve, 10, "clamped high");
  assert.equal(wild.cfg.fauxCrt.noise, 0, "clamped low");
  assert.equal(wild.cfg.fauxCrt.wave, 7, "a numeric string counts");
  assert.equal(wild.cfg.fauxCrt.flicker, 3, "rounded to a whole step");
  assert.equal(wild.cfg.fauxCrt.mask, false, "only a real boolean turns a toggle on");
  assert.equal(wild.cfg.fauxCrt.reflection, true);
  assert.equal(wild.errors.length, 0);
  const tube = validateConfig({ crtMode: true, fauxCrt: { on: true } });
  assert.equal(tube.ok, true);
  assert.equal(tube.cfg.fauxCrt.on, false, "CRT mode wins");
  assert.ok(tube.errors.some((e) => /FAUX CRT TURNED OFF/.test(e)), "and says so");
  assert.equal(tube.cfg.fauxCrt.curve, 3, "the sliders keep their values for when the tube goes away");
});

test("schema keeps overscan per axis and reads a legacy overscanPercent into both", () => {
  const { validateConfig } = require("../config-schema.js");
  const fresh = validateConfig({}).cfg;
  assert.equal(fresh.overscanX, 7);
  assert.equal(fresh.overscanY, 7);
  assert.ok(!("overscanPercent" in fresh), "the single value is not written back");
  const legacy = validateConfig({ overscanPercent: 10 }).cfg;
  assert.equal(legacy.overscanX, 10);
  assert.equal(legacy.overscanY, 10);
  const both = validateConfig({ overscanPercent: 10, overscanX: 3 }).cfg;
  assert.equal(both.overscanX, 3, "an explicit axis wins");
  assert.equal(both.overscanY, 10, "the other axis takes the legacy value");
});

test("schema writes exactly the keys the README documents, nothing vestigial", () => {
  const { validateConfig, DEFAULT_CONFIG } = require("../config-schema.js");
  const cfg = validateConfig(DEFAULT_CONFIG).cfg;
  assert.deepEqual(Object.keys(cfg).sort(), [
    "channelName", "channels", "cheerlights", "colors", "crawl", "crtInkText", "crtMode", "dadJokes",
    "dailyReloadHour", "facts", "fauxCrt", "feeds", "jarvis", "maxItemsPerFeed", "messages", "music", "overscanX", "overscanY",
    "pageSeconds", "port", "preview", "refreshMinutes", "rotation", "tagline", "textScale", "timeFormat",
    "tuner", "weather",
  ]);
  assert.deepEqual(Object.keys(cfg.weather.location).sort(), ["latitude", "longitude", "name", "timezone"]);
});

test("schema rejects duplicate channel numbers and sorts the dial", async () => {
  const { validateConfig } = require("../config-schema.js");
  const r = validateConfig({
    channels: [
      { number: 90, type: "video", folder: "cartoons" },
      { number: 82, type: "bulletin" },
      { number: 90, type: "video", folder: "cartoons" },
    ],
  });
  assert.equal(r.cfg.channels.length, 2);
  assert.deepEqual(r.cfg.channels.map((c) => c.number), [82, 90]);
  assert.ok(r.errors.some((e) => e.includes("DUPLICATE CHANNEL NUMBER")));
});

test("schema drops traversal folders and urlless externals", async () => {
  const { validateConfig } = require("../config-schema.js");
  const r = validateConfig({
    channels: [
      { number: 5, type: "video", folder: "../secrets" },
      { number: 6, type: "external", url: "ftp://nope" },
      { number: 7, type: "bulletin" },
    ],
  });
  assert.deepEqual(r.cfg.channels.map((c) => c.number), [7]);
});

test("parseYouTube reads every kind of YouTube address", () => {
  const { parseYouTube } = require("../config-schema.js");
  const V = "dQw4w9WgXcQ", C = "UCg6VfojYE8k2cTLfA64fOTw";
  const cases = [
    [V, { video: V }],
    ["https://www.youtube.com/watch?v=" + V + "&t=42", { video: V }],
    ["youtube.com/watch?v=" + V, { video: V }],
    ["https://m.youtube.com/watch?v=" + V, { video: V }],
    ["https://youtu.be/" + V + "?si=abc", { video: V }],
    ["https://www.youtube.com/live/" + V, { video: V }],
    ["https://www.youtube.com/embed/" + V, { video: V }],
    ["https://www.youtube-nocookie.com/embed/" + V, { video: V }],
    ["https://www.youtube.com/shorts/" + V, { video: V }],
    [C, { channel: C }],
    ["https://www.youtube.com/channel/" + C, { channel: C }],
    ["https://www.youtube.com/channel/" + C + "/live", { channel: C }],
    ["https://www.youtube.com/embed/live_stream?channel=" + C, { channel: C }],
    ["https://www.youtube.com/@cheerlights/live", { handle: "@cheerlights" }],
    ["@cheerlights", { handle: "@cheerlights" }],
  ];
  for (const [input, want] of cases) assert.deepEqual(parseYouTube(input), want, input);
  for (const bad of ["", "   ", "https://example.com/watch?v=" + V, "https://www.youtube.com/watch?v=short", "https://youtu.be/", "https://www.youtube.com/feed/subscriptions", "javascript:alert(1)", null, 42]) {
    assert.equal(parseYouTube(bad), null, String(bad));
  }
});

test("schema keeps youtube channels by what they point at", () => {
  const { validateConfig } = require("../config-schema.js");
  const C = "UCg6VfojYE8k2cTLfA64fOTw";
  const r = validateConfig({
    channels: [
      { number: 20, type: "youtube", url: "https://youtu.be/dQw4w9WgXcQ", fit: "fill", title: "A \u2014 Title" },
      { number: 21, type: "youtube", url: "https://www.youtube.com/@cheerlights/live", channel: C },
      { number: 22, type: "youtube", url: "https://www.youtube.com/@cheerlights/live" },
      { number: 23, type: "youtube", url: "https://example.com/" },
      { number: 24, type: "youtube", channel: C, fit: "sideways" },
      { number: 25, type: "youtube", url: "https://youtu.be/dQw4w9WgXcQ", channel: C },
    ],
  });
  const by = Object.fromEntries(r.cfg.channels.map((c) => [c.number, c]));
  assert.deepEqual(Object.keys(by).map(Number), [20, 21, 24, 25]);
  assert.equal(by[20].video, "dQw4w9WgXcQ");
  assert.equal(by[20].fit, "fill");
  assert.equal(by[20].title, "A - Title");
  assert.equal(by[21].channel, C, "a handle keeps the channel id the control room looked up");
  assert.equal(by[21].video, undefined);
  assert.equal(by[24].channel, C);
  assert.equal(by[24].fit, "fit", "an unknown fit falls back to the whole picture");
  assert.equal(by[25].video, "dQw4w9WgXcQ", "the address wins over a stale channel id");
  assert.equal(by[25].channel, undefined);
  assert.ok(r.errors.some((e) => /CHANNEL 22: YOUTUBE @CHEERLIGHTS NOT LOOKED UP/.test(e)));
  assert.ok(r.errors.some((e) => /CHANNEL 23: YOUTUBE WITHOUT A VIDEO OR CHANNEL ADDRESS/.test(e)));
});

test("GET /api/youtube looks up videos, channels, and handles", async () => {
  const get = async (u) => {
    const r = await fetch(base + "/api/youtube?url=" + encodeURIComponent(u));
    return { status: r.status, body: r.headers.get("content-type").includes("json") ? await r.json() : await r.text() };
  };
  assert.deepEqual(await get("https://youtu.be/dQw4w9WgXcQ"), { status: 200, body: { video: "dQw4w9WgXcQ", title: "Saturday - Morning Live" } });
  assert.deepEqual(await get("https://youtu.be/aaaaaaaaaaa"), { status: 200, body: { video: "aaaaaaaaaaa" } }, "no title is not an error");
  assert.deepEqual(await get("https://www.youtube.com/@cheerlights/live"), { status: 200, body: { channel: "UCg6VfojYE8k2cTLfA64fOTw", title: "CheerLights & Friends" } });
  assert.deepEqual(await get("UCg6VfojYE8k2cTLfA64fOTw"), { status: 200, body: { channel: "UCg6VfojYE8k2cTLfA64fOTw", title: "CheerLights & Friends" } });
  assert.deepEqual(await get("UCaaaaaaaaaaaaaaaaaaaaaa"), { status: 200, body: { channel: "UCaaaaaaaaaaaaaaaaaaaaaa" } }, "a channel id needs no lookup to play");
  const missing = await get("@nobody-here");
  assert.equal(missing.status, 400);
  assert.match(missing.body, /NO YOUTUBE CHANNEL FOUND FOR @NOBODY-HERE/);
  const notYt = await get("https://example.com/x");
  assert.equal(notYt.status, 400);
});

test("GET /api/channels lists folders and naturally sorts playlists", async () => {
  writeConfig(
    Object.assign(configFor(upstream.address().port), {
      channels: [
        { number: 82, type: "bulletin" },
        { number: 90, type: "video", folder: "cartoons" },
      ],
    }),
    2
  );
  const r = await fetch(base + "/api/channels");
  const j = await r.json();
  const cartoons = j.folders.find((f) => f.folder === "cartoons");
  assert.equal(cartoons.files, 3); // notes.txt and .durations.json excluded
  const ch = j.channels.find((c) => c.number === 90);
  assert.deepEqual(ch.files.map((f) => f.file), ["S01.E1.mp4", "S01.E2.mp4", "S01.E10.mp4"]);
  assert.equal(ch.files[0].duration, 31.2); // cached
  assert.equal(ch.files[1].duration, null); // not probed yet
});

test("GET /api/channels lists a channel of several folders one folder at a time, across drives", async () => {
  writeConfig(
    Object.assign(configFor(upstream.address().port), {
      channels: [
        { number: 82, type: "bulletin" },
        { number: 17, type: "video", folders: ["cartoons", "Beavis and Butthead", "nope"], breaks: { folder: "spots", everyMinutes: 8, spots: 3 } },
        { number: 90, type: "video", folder: "cartoons" },
      ],
    }),
    2
  );
  const j = await (await fetch(base + "/api/channels")).json();
  const block = j.channels.find((c) => c.number === 17);
  assert.equal(block.folder, "cartoons", "the first folder, for readers from before");
  assert.deepEqual(block.sources.map((s) => s.folder), ["cartoons", "Beavis and Butthead", "nope"], "in the channel's order");
  assert.deepEqual(block.sources[0].files.map((f) => f.file), ["S01.E1.mp4", "S01.E2.mp4", "S01.E10.mp4"]);
  assert.deepEqual(block.sources[1].files.map((f) => f.file), ["BB01.mp4", "BB02.mp4"], "a folder on a drive");
  assert.deepEqual(block.sources[2].files, [], "a folder on no drive is empty, not an error");
  assert.deepEqual(block.files.map((f) => f.file), ["S01.E1.mp4", "S01.E2.mp4", "S01.E10.mp4", "BB01.mp4", "BB02.mp4"], "files is every program file");
  assert.equal(block.sources[1].files[0].url, "channels/Beavis%20and%20Butthead/BB01.mp4");
  assert.deepEqual(block.breaks.files.map((f) => f.file), ["ad-1.mp4", "ad-2.mp4"]);
  // A one-folder channel answers as it always did, with its one source alongside.
  const one = j.channels.find((c) => c.number === 90);
  assert.deepEqual(one.sources.map((s) => s.folder), ["cartoons"]);
  assert.deepEqual(one.files, one.sources[0].files);
});

test("POST /api/channels/durations records only real files, guarded", async () => {
  const noHeader = await fetch(base + "/api/channels/durations", {
    method: "POST",
    body: JSON.stringify({ folder: "cartoons", durations: { "S01.E2.mp4": 12 } }),
  });
  assert.equal(noHeader.status, 403);
  const r = await fetch(base + "/api/channels/durations", {
    method: "POST",
    headers: { "content-type": "application/json", "x-cable82-config": "1" },
    body: JSON.stringify({ folder: "cartoons", durations: { "S01.E2.mp4": 29.9, "ghost.mp4": 10, "S01.E10.mp4": -5 } }),
  });
  const j = await r.json();
  assert.equal(j.ok, true);
  assert.equal(j.wrote, 1);
  const again = await (await fetch(base + "/api/channels")).json();
  const ch = again.channels.find((c) => c.number === 90);
  assert.equal(ch.files.find((f) => f.file === "S01.E2.mp4").duration, 29.9);
});

test("POST /api/tune broadcasts an event with a rising sequence to SSE listeners", async () => {
  // open an SSE listener
  const events = [];
  const es = await new Promise((resolve, reject) => {
    const req = http.get(base + "/api/events", (res) => {
      let buf = "";
      res.on("data", (c) => {
        buf += c;
        let idx;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const ev = /event: (\S+)/.exec(chunk);
          const data = /data: (.*)/.exec(chunk);
          if (ev && data) events.push({ event: ev[1], data: JSON.parse(data[1]) });
        }
      });
      resolve({ req, res });
    });
    req.on("error", reject);
  });
  await new Promise((r) => setTimeout(r, 100));
  const t1 = await (await fetch(base + "/api/tune", { method: "POST", body: JSON.stringify({ cmd: "up" }) })).json();
  const t2 = await (await fetch(base + "/api/tune", { method: "POST", body: JSON.stringify({ cmd: "set", channel: 90 }) })).json();
  assert.ok(t2.seq > t1.seq);
  await new Promise((r) => setTimeout(r, 150));
  es.req.destroy();
  const tunes = events.filter((e) => e.event === "tune");
  assert.equal(tunes.length, 2);
  assert.equal(tunes[0].data.cmd, "up");
  assert.deepEqual(tunes[1].data, { seq: t2.seq, cmd: "set", channel: 90 });
  const hello = events.find((e) => e.event === "hello");
  assert.ok(hello, "the stream opens with a hello");
  // The display's build token: 12 hex characters, stable for one server
  // process, so a reconnect after a restart can tell a stale page to reload.
  assert.match(hello.data.build, /^[0-9a-f]{12}$/);
  assert.equal(hello.data.build, displayBuild());
  // And the config version, so a hand edit while the stream was down is
  // noticed on reconnect without the display polling for it.
  const cfg = await (await fetch(base + "/api/config")).json();
  assert.equal(hello.data.config, cfg.version);
});

test("the hello's config token moves when config.json does", async () => {
  const upstreamPort = upstream.address().port;
  const readHello = () =>
    new Promise((resolve, reject) => {
      const req = http.get(base + "/api/events", (res) => {
        let buf = "";
        res.on("data", (c) => {
          buf += c;
          const m = /event: hello\ndata: (.*)\n/.exec(buf);
          if (m) {
            req.destroy();
            resolve(JSON.parse(m[1]));
          }
        });
      });
      req.on("error", reject);
    });
  const before = await readHello();
  writeConfig({ ...configFor(upstreamPort), channelName: "MOVED" }, 20);
  const after = await readHello();
  assert.notEqual(after.config, before.config);
  assert.equal(after.build, before.build, "the display files did not change");
});

test("the remote's volume and power keys ride the same bus", async () => {
  const events = [];
  const req = await new Promise((resolve, reject) => {
    const q = http.get(base + "/api/events", (res) => {
      let buf = "";
      res.on("data", (c) => {
        buf += c;
        let idx;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const ev = /event: (\S+)/.exec(chunk);
          const data = /data: (.*)/.exec(chunk);
          if (ev && data) events.push({ event: ev[1], data: JSON.parse(data[1]) });
        }
      });
      resolve(q);
    });
    q.on("error", reject);
  });
  await new Promise((r) => setTimeout(r, 100));
  const v = await (await fetch(base + "/api/tune", { method: "POST", body: JSON.stringify({ cmd: "volume" }) })).json();
  const p = await (await fetch(base + "/api/tune", { method: "POST", body: JSON.stringify({ cmd: "power" }) })).json();
  assert.equal(v.ok, true);
  assert.equal(p.listeners, 1); // the remote reads this to say "one set is listening"
  await new Promise((r) => setTimeout(r, 150));
  req.destroy();
  const tunes = events.filter((e) => e.event === "tune").map((e) => e.data);
  assert.deepEqual(tunes, [{ seq: v.seq, cmd: "volume" }, { seq: p.seq, cmd: "power" }]);
});

test("POST /api/tune validates commands", async () => {
  const bad = await fetch(base + "/api/tune", { method: "POST", body: JSON.stringify({ cmd: "explode" }) });
  assert.equal(bad.status, 400);
  assert.match(await bad.text(), /up, down, set, volume, volumeUp, volumeDown, OR power/);
  // the two directions of a stick are commands like any other
  for (const cmd of ["volumeUp", "volumeDown"]) {
    const r = await fetch(base + "/api/tune", { method: "POST", body: JSON.stringify({ cmd }) });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).ok, true);
  }
  assert.equal((await (await fetch(base + "/api/tune")).json()).last.cmd, "volumeDown");
  const noChannel = await fetch(base + "/api/tune", { method: "POST", body: JSON.stringify({ cmd: "set" }) });
  assert.equal(noChannel.status, 400);
});

test("static serving honors Range requests (how video seeks)", async () => {
  const whole = await fetch(base + "/README.md");
  assert.equal(whole.status, 200);
  assert.equal(whole.headers.get("accept-ranges"), "bytes");
  const text = await whole.text();
  const part = await fetch(base + "/README.md", { headers: { range: "bytes=2-5" } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get("content-range"), "bytes 2-5/" + text.length);
  assert.equal(await part.text(), text.slice(2, 6));
  const off = await fetch(base + "/README.md", { headers: { range: "bytes=999999999-" } });
  assert.equal(off.status, 416);
});

test("a dropped range request closes its file (no leaked descriptors)", async () => {
  // <video> opens, reads a little, and drops the connection many times per
  // program; after 12 hours on the air a Pi had 300 leaked open files.
  // Static files come from the project root; channels/* is gitignored, so a
  // throwaway file there is served and never committed.
  const big = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "channels", "tmp-fd-leak.bin");
  fs.writeFileSync(big, Buffer.alloc(8 * 1024 * 1024, 7));
  const opened = [];
  const real = fs.createReadStream;
  fs.createReadStream = function (...args) {
    const st = real.apply(this, args);
    opened.push(st);
    return st;
  };
  try {
    await new Promise((resolve, reject) => {
      const req = http.get(base + "/channels/tmp-fd-leak.bin", { headers: { range: "bytes=1000-" } }, (res) => {
        assert.equal(res.statusCode, 206);
        res.once("data", () => req.destroy()); // the client walks away mid-stream
        res.on("close", resolve);
        res.on("error", () => {}); // aborted by us
      });
      req.on("error", (e) => (e.code === "ECONNRESET" ? resolve() : reject(e)));
    });
  } finally {
    fs.createReadStream = real;
    fs.rmSync(big, { force: true });
  }
  assert.equal(opened.length, 1);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(opened[0].destroyed, true, "read stream torn down with the response");
  assert.equal(opened[0].closed, true, "file descriptor released");
});

test("naturalCompare orders seasons and episodes like a human", () => {
  const { naturalCompare } = require("../config-schema.js");
  const names = ["S01.E10.mp4", "S02.E1.mp4", "S01.E2.mp4", "S01.E1.mp4"];
  assert.deepEqual(names.sort(naturalCompare), ["S01.E1.mp4", "S01.E2.mp4", "S01.E10.mp4", "S02.E1.mp4"]);
});

test("naturalCompare survives mixed zero-padding (S1E2 airs before S01E10)", () => {
  const { naturalCompare } = require("../config-schema.js");
  assert.ok(naturalCompare("S1E2.mp4", "S01E10.mp4") < 0);
  assert.deepEqual(
    ["S01E10.mp4", "S1E2.mp4", "S1E1.mp4"].sort(naturalCompare),
    ["S1E1.mp4", "S1E2.mp4", "S01E10.mp4"]
  );
  // Only-padding differences still order deterministically.
  assert.ok(naturalCompare("S1E2.mp4", "S01E2.mp4") !== 0);
});

test("/api/tune answers 403 while HTTP tuning is switched off", async () => {
  const upstreamPort = upstream.address().port;
  writeConfig({ ...configFor(upstreamPort), tuner: { sources: { http: false } } }, 2);
  const get = await fetch(base + "/api/tune");
  assert.equal(get.status, 403);
  const post = await fetch(base + "/api/tune", { method: "POST", body: JSON.stringify({ cmd: "up" }) });
  assert.equal(post.status, 403);
  writeConfig(configFor(upstreamPort), 4);
  const back = await fetch(base + "/api/tune");
  assert.equal(back.status, 200);
});

test("405 responses carry an Allow header", async () => {
  const r = await fetch(base + "/api/tune", { method: "DELETE" });
  assert.equal(r.status, 405);
  assert.equal(r.headers.get("allow"), "GET, POST");
  const d = await fetch(base + "/api/channels/durations");
  assert.equal(d.status, 405);
  assert.equal(d.headers.get("allow"), "POST");
});

test("schema accepts an overnight window, and 0 is a channel like any other", async () => {
  const upstreamPort = upstream.address().port;
  writeConfig({
    ...configFor(upstreamPort),
    channels: [
      { number: 82, type: "bulletin" },
      { number: 0, type: "video", folder: "cartoons" },
      { number: 9, type: "video", folder: "cartoons", mode: "schedule",
        schedule: [{ days: ["sat"], start: "20:00", end: "01:00" }] },
    ],
  }, 6);
  const j = await (await fetch(base + "/api/config")).json();
  const nums = j.config.channels.map((c) => c.number);
  assert.deepEqual(nums, [0, 9, 82]); // 0 belongs to whoever asks for it
  const nine = j.config.channels[1];
  assert.equal(nine.schedule.length, 1);
  assert.equal(nine.schedule[0].start, "20:00");
  assert.equal(nine.schedule[0].end, "01:00"); // overnight window kept as written
  writeConfig(configFor(upstreamPort), 8);
});

test("schema keeps a channel's breaks, clamps the numbers, drops a same-folder break", async () => {
  const { validateConfig, BREAKS } = require("../config-schema.js");
  const r = validateConfig({
    channels: [
      { number: 82, type: "bulletin" },
      { number: 3, type: "video", folder: "movies", breaks: { folder: "spots", everyMinutes: 999, spots: 0 } },
      { number: 4, type: "video", folder: "movies", breaks: { folder: "spots" } },
      { number: 5, type: "video", folder: "movies", breaks: { folder: "movies", everyMinutes: 10, spots: 2 } },
      { number: 6, type: "video", folder: "movies", breaks: { folder: "../etc", everyMinutes: 10, spots: 2 } },
      { number: 7, type: "video", folder: "movies", breaks: { folder: "", everyMinutes: 10, spots: 2 } },
    ],
  });
  const by = Object.fromEntries(r.cfg.channels.map((c) => [c.number, c]));
  assert.deepEqual(by[3].breaks, { folder: "spots", everyMinutes: BREAKS.everyMinutes.max, spots: BREAKS.spots.min });
  assert.deepEqual(by[4].breaks, { folder: "spots", everyMinutes: BREAKS.everyMinutes.dflt, spots: BREAKS.spots.dflt });
  assert.equal(by[5].breaks, undefined); // the program folder cannot be its own break
  assert.ok(r.errors.some((e) => e.includes("CHANNEL 5") && e.includes("PROGRAM FOLDER")));
  assert.equal(by[6].breaks, undefined);
  assert.ok(r.errors.some((e) => e.includes("CHANNEL 6") && e.includes("BAD BREAKS FOLDER")));
  assert.equal(by[7].breaks, undefined); // an empty folder is "no breaks", not an error
  assert.ok(!r.errors.some((e) => e.includes("CHANNEL 7")));
  assert.equal(by[7].folder, "movies"); // the channel itself is untouched
});

test("GET /api/channels carries a programmed channel's spots with their cached durations", async () => {
  const upstreamPort = upstream.address().port;
  writeConfig(
    Object.assign(configFor(upstreamPort), {
      channels: [
        { number: 82, type: "bulletin" },
        { number: 3, type: "video", folder: "cartoons", breaks: { folder: "spots", everyMinutes: 0, spots: 2 } },
        { number: 90, type: "video", folder: "cartoons" },
      ],
    }),
    10
  );
  const j = await (await fetch(base + "/api/channels")).json();
  const three = j.channels.find((c) => c.number === 3);
  assert.equal(three.breaks.folder, "spots");
  assert.deepEqual(three.breaks.files.map((f) => f.file), ["ad-1.mp4", "ad-2.mp4"]);
  assert.equal(three.breaks.files[0].duration, 30); // cached
  assert.equal(three.breaks.files[1].duration, null); // not probed yet
  assert.equal(three.breaks.files[0].url, "channels/spots/ad-1.mp4");
  const ninety = j.channels.find((c) => c.number === 90);
  assert.equal(ninety.breaks, undefined); // a plain channel stays plain
  assert.ok(j.folders.some((f) => f.folder === "spots" && f.files === 2)); // the picker sees the spots folder too
  writeConfig(configFor(upstreamPort), 12);
});

// ---------- jarvis ----------

// Listen on the bus and collect events until `stop()`.
async function listenBus() {
  const events = [];
  const req = await new Promise((resolve, reject) => {
    const r = http.get(base + "/api/events", (res) => {
      let buf = "";
      res.on("data", (c) => {
        buf += c;
        let idx;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const ev = /event: (\S+)/.exec(chunk);
          const data = /data: (.*)/.exec(chunk);
          if (ev && data) events.push({ event: ev[1], data: JSON.parse(data[1]) });
        }
      });
      resolve(r);
    });
    r.on("error", reject);
  });
  await new Promise((r) => setTimeout(r, 100));
  return { events, stop: () => req.destroy() };
}

const jarvisPost = (body) => fetch(base + "/api/jarvis", { method: "POST", body: JSON.stringify(body) });

test("POST /api/jarvis puts a line on the bus, cleaned and capped", async () => {
  const upstreamPort = upstream.address().port;
  writeConfig(configFor(upstreamPort), 11);
  const bus = await listenBus();
  const r = await jarvisPost({ text: "  Good\tevening,\u0007 CABLE 82.  " });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.text, "Good evening, CABLE 82.");
  const long = await (await jarvisPost({ text: "x".repeat(500) })).json();
  assert.equal(long.text.length, 240);
  await new Promise((res) => setTimeout(res, 150));
  bus.stop();
  const said = bus.events.filter((e) => e.event === "jarvis");
  assert.equal(said.length, 2);
  assert.equal(said[0].data.seq, j.seq);
  assert.equal(said[0].data.text, "Good evening, CABLE 82.");
  assert.ok(said[1].data.seq > said[0].data.seq);
});

test("POST /api/jarvis answers the weather and CheerLights from what the station knows", async () => {
  const upstreamPort = upstream.address().port;
  const cfg = configFor(upstreamPort);
  cfg.weather = { location: { name: "Boston, MA", latitude: 42.36, longitude: -71.06, timezone: "America/New_York" }, tempUnit: "F", windUnit: "mph" };
  cfg.cheerlights = { enabled: true };
  writeConfig(cfg, 12);
  const wx = await (await jarvisPost({ ask: "weather" })).json();
  assert.equal(wx.text, "It's 72 degrees and partly cloudy in Boston, MA. High of 78, low of 61.");
  const cheer = await (await jarvisPost({ ask: "cheerlights" })).json();
  assert.equal(cheer.text, "CheerLights is purple right now.");
});

test("POST /api/jarvis refuses what it cannot say, and stays quiet when switched off", async () => {
  const upstreamPort = upstream.address().port;
  const cfg = configFor(upstreamPort);
  writeConfig(cfg, 13);
  assert.equal((await jarvisPost({ ask: "stocks" })).status, 400);
  assert.equal((await jarvisPost({ text: "   " })).status, 400);
  assert.equal((await jarvisPost({})).status, 400);
  assert.equal((await fetch(base + "/api/jarvis", { method: "POST", body: "{nope" })).status, 400);
  assert.equal((await fetch(base + "/api/jarvis", { method: "PUT" })).status, 405);
  // No place set: the weather answer says why instead of inventing one.
  assert.equal((await jarvisPost({ ask: "weather" })).status, 503);
  cfg.jarvis = { enabled: false };
  writeConfig(cfg, 14);
  assert.equal((await jarvisPost({ text: "hello" })).status, 403);
});

test("Jarvis speaks through the voice when there is one, and keeps only the last few clips", async () => {
  const cfgPath = path.join(tmpDir, "jarvis-voice.json");
  fs.writeFileSync(cfgPath, JSON.stringify({}));
  const spoken = [];
  const wav = (line) => Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(40), Buffer.from(line)]);
  const app2 = createApp({
    configPath: cfgPath,
    mediaScanDirs: [],
    speak: (line, j) => {
      spoken.push({ line, voice: j.espeakVoice, speed: j.speed });
      return wav(line);
    },
  });
  await new Promise((r) => app2.listen(0, "127.0.0.1", r));
  const base2 = "http://127.0.0.1:" + app2.address().port;
  try {
    const say = async (text) => (await fetch(base2 + "/api/jarvis", { method: "POST", body: JSON.stringify({ text }) })).json();
    const first = await say("one");
    assert.equal(first.voice, true);
    assert.deepEqual(spoken[0], { line: "one", voice: "en-us+m3", speed: 150 });
    const clip = await fetch(base2 + "/api/jarvis/" + first.seq + ".wav");
    assert.equal(clip.status, 200);
    assert.equal(clip.headers.get("content-type"), "audio/wav");
    assert.deepEqual(Buffer.from(await clip.arrayBuffer()), wav("one"));
    for (const t of ["two", "three", "four", "five", "six", "seven"]) await say(t);
    assert.equal((await fetch(base2 + "/api/jarvis/" + first.seq + ".wav")).status, 404, "the oldest clip is gone");
    assert.equal((await fetch(base2 + "/api/jarvis/999.wav")).status, 404);
    // voice: false in the config: on screen only.
    fs.writeFileSync(cfgPath, JSON.stringify({ jarvis: { voice: false } }));
    await new Promise((r) => setTimeout(r, 1100));
    const quiet = await say("quiet");
    assert.equal(quiet.voice, false);
  } finally {
    app2.close();
  }
});

test("without espeak-ng Jarvis promises no voice, so the set never asks for a missing clip", async () => {
  const cfgPath = path.join(tmpDir, "jarvis-novoice.json");
  fs.writeFileSync(cfgPath, JSON.stringify({}));
  const app2 = createApp({ configPath: cfgPath, mediaScanDirs: [], espeak: path.join(tmpDir, "no-such-espeak") });
  await new Promise((r) => app2.listen(0, "127.0.0.1", r));
  try {
    const r = await (await fetch("http://127.0.0.1:" + app2.address().port + "/api/jarvis", { method: "POST", body: JSON.stringify({ text: "hello" }) })).json();
    assert.equal(r.ok, true);
    assert.equal(r.voice, false);
  } finally {
    app2.close();
  }
});

test("GET /api/jarvis says what he can do, and the time and a joke come from the station", async () => {
  const upstreamPort = upstream.address().port;
  const cfg = configFor(upstreamPort);
  cfg.jarvis = { name: "max 82", voice: false };
  cfg.timeFormat = "24h";
  cfg.dadJokes = ["I only know 25 letters of the alphabet. I don't know Y."];
  writeConfig(cfg, 15);
  const about = await (await fetch(base + "/api/jarvis")).json();
  assert.deepEqual(about, {
    enabled: true, name: "MAX 82", voice: false, asks: ["weather", "cheerlights", "time", "joke"], maxText: 240, listeners: 0,
  });
  const bus = await listenBus();
  const time = await (await jarvisPost({ ask: "time" })).json();
  assert.match(time.text, /^It's \d{1,2}:\d\d\.$/, "24-hour, no AM or PM");
  const joke = await (await jarvisPost({ ask: "joke" })).json();
  assert.equal(joke.text, "I only know 25 letters of the alphabet. I don't know Y.");
  await new Promise((res) => setTimeout(res, 150));
  bus.stop();
  assert.equal(bus.events.find((e) => e.event === "jarvis").data.name, "MAX 82", "the set gets his name with each line");
  cfg.dadJokes = [];
  writeConfig(cfg, 16);
  assert.equal((await jarvisPost({ ask: "joke" })).status, 503);
  cfg.jarvis = { enabled: false };
  writeConfig(cfg, 17);
  const off = await (await fetch(base + "/api/jarvis")).json();
  assert.equal(off.enabled, false, "GET still answers while he is switched off");
});
