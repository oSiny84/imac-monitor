// Browser-controller regression tests using Node's built-in modules and a small
// DOM double. No browser or production services are started by this test.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

class Element {
  constructor() {
    this.hidden = false;
    this.textContent = "";
    this.children = [];
    this.listeners = {};
    this.value = "";
    this.disabled = false;
    this.checked = false;
    this.dataset = {};
    const classes = new Set();
    this.classList = {
      add: (value) => classes.add(value), remove: (value) => classes.delete(value),
      toggle: (value, on) => on ? classes.add(value) : classes.delete(value),
    };
  }
  addEventListener(name, callback) { this.listeners[name] = callback; }
  removeAttribute(name) { delete this[name]; }
  replaceChildren(...children) { this.children = children; }
  append(child) { this.children.push(child); }
  querySelectorAll(selector) {
    if (selector === "button") return this.children;
    if (selector === ".recording-check") return this.children.map((card) => card.querySelector(".recording-check"));
    return selector === "video" ? this.children.map((card) => card.video) : selector === "img" ? this.children.map((card) => card.image) : [];
  }
  pause() { this.paused = true; }
  load() {}
}

async function flush() { await new Promise(setImmediate); }

async function fixture(mediaOnline, options = {}) {
  const ids = ["login-panel", "app", "connection", "login-form", "login-error", "live-player",
    "live-unavailable", "media-status", "recordings", "recordings-empty", "recording-template",
    "logout", "reload-live", "refresh-recordings", "live-view", "recordings-view", "monitor-state", "monitor-detail",
    "capture-fps", "last-frame", "last-recording", "disk-free", "watchdog-count",
    "recording-from", "recording-to", "recording-filter", "clear-recording-filter", "recording-results", "recording-timezone",
    "previous-recordings", "next-recordings", "recording-page", "protected-only", "protection-summary",
    "protection-warning", "protection-message", "retention-warning", "live-quality", "live-waiting", "recording-mode",
    "record-hours", "record-start", "record-stop", "record-state", "audio-state", "slim-state",
    "talk-button", "talk-volume", "talk-volume-value", "talk-state",
    "debug-view", "debug-checks", "debug-state", "debug-command", "debug-output",
    "select-page", "delete-selected", "delete-all"];
  const elements = Object.fromEntries(ids.map((id) => [id, new Element()]));
  elements["recording-template"].content = { firstElementChild: { cloneNode() {
    const card = new Element();
    card.video = new Element();
    const fields = Object.fromEntries([".recording-date", ".recording-size", ".recording-summary", ".recording-thumbnail", ".thumbnail-placeholder", ".recording-download", ".recording-protect", ".recording-protection-state", ".recording-delete", ".recording-check"]
      .map((selector) => [selector, new Element()]));
    card.image = fields[".recording-thumbnail"];
    card.querySelector = (selector) => selector === "video" ? card.video : fields[selector];
    return card;
  } } };
  const tabs = ["live", "recordings", "debug"].map((view) => Object.assign(new Element(), { dataset: { view } }));
  const visibilityListeners = [];
  const document = {
    hidden: false,
    querySelector: (selector) => elements[selector.slice(1)],
    querySelectorAll: () => tabs,
    createElement: () => new Element(),
    addEventListener(name, callback) { if (name === "visibilitychange") visibilityListeners.push(callback); },
  };
  const api = { mediaOnline, blocked: false, release: null, interval: null, monitoring: options.monitoring ?? null,
    demands: [], failDemand: false, timeout: null, now: 1000,
    recording: null, recordingUntil: "2026-11-08T13:00:00Z", recordingStarts: [], recordingStops: [], failRecording: false,
    confirmUnprotect: true, protectionRequests: [], blockProtection: false, finishProtection: null, failProtection: false,
    deleteRequests: [], failDelete: false, bulkRequests: [], promptAnswer: null, checkRuns: [], failCheck: false,
    recordingRequests: [], blockRecordings: false, pendingRecordings: [], recordings: [
      { id: "example.mp4", startedAt: "2026-10-20T03:00:00Z", sizeBytes: 1024, url: "/recordings/example.mp4",
        protected: false, protectionSupported: true, protectionAvailable: true,
        thumbnailURL: "/api/recordings/example.mp4/thumbnail", downloadURL: "/recordings/example.mp4?download=1" },
    ] };
  const response = (body, status = 200) => ({ ok: status < 400, status, headers: { get: () => "application/json" }, json: async () => body });
  const fetch = async (url, options = {}) => {
    if (url === "/api/session") return response({ authenticated: true, csrfToken: "session-one" });
    if (url === "/api/logout") return response({ authenticated: false });
    if (url === "/api/live/demand") {
      api.demands.push(options);
      return api.failDemand ? response({ error: "demand failed" }, 500) : { ok: true, status: 204, headers: { get: () => "" } };
    }
    if (url === "/api/recording/start") {
      api.recordingStarts.push(options);
      if (api.failRecording) return response({ error: "녹화 시간은 1~24시간이어야 합니다." }, 400);
      api.recording = { until: api.recordingUntil, hours: JSON.parse(options.body).hours, requestedAt: "2026-11-08T09:00:00Z" };
      return response(api.recording);
    }
    if (url === "/api/recording/stop") {
      api.recordingStops.push(options);
      api.recording = null;
      return { ok: true, status: 204, headers: { get: () => "" } };
    }
    if (url.startsWith("/api/recordings?")) {
      api.recordingRequests.push(url);
      const query = new URL(url, "https://camera.example").searchParams;
      const items = api.recordings.filter((item) => (!query.has("from") || item.startedAt >= query.get("from")) &&
        (!query.has("to") || item.startedAt < query.get("to")) && (!query.has("protected") || item.protected));
      const offset = Number(query.get("offset"));
      const limit = Number(query.get("limit"));
      const protectedItems = api.recordings.filter((item) => item.protected);
      const result = { recordings: items.slice(offset, offset + limit), total: items.length, hasMore: offset + limit < items.length,
        protectedCount: protectedItems.length, protectedBytes: protectedItems.reduce((sum, item) => sum + item.sizeBytes, 0) };
      if (api.blockRecordings) return new Promise((resolve) => api.pendingRecordings.push(() => resolve(response(result))));
      return response(result);
    }
    if (url === "/api/recordings/delete") {
      const body = JSON.parse(options.body);
      api.bulkRequests.push({ body, options });
      const doomed = body.all ? api.recordings.filter((item) => (!body.from || item.startedAt >= body.from) && (!body.to || item.startedAt < body.to))
        : api.recordings.filter((item) => body.ids.includes(item.id));
      const kept = doomed.filter((item) => item.protected);
      api.recordings = api.recordings.filter((item) => item.protected || !doomed.includes(item));
      return response({ deleted: doomed.length - kept.length, protected: kept.length, skipped: 0, missing: 0, failed: 0 });
    }
    if (options.method === "DELETE" && url.startsWith("/api/recordings/")) {
      api.deleteRequests.push({ url, options });
      if (api.failDelete) return response({ error: "보호된 녹화는 삭제할 수 없습니다. 먼저 보호를 해제하세요." }, 409);
      const id = decodeURIComponent(url.split("/")[3]);
      api.recordings = api.recordings.filter((item) => item.id !== id);
      return { ok: true, status: 204, headers: { get: () => "" } };
    }
    if (url.endsWith("/protection")) {
      api.protectionRequests.push({ url, options });
      const finish = () => {
        if (api.failProtection) return response({ error: "보호 저장 실패" }, 503);
        const value = JSON.parse(options.body).protected;
        const id = decodeURIComponent(url.split("/")[3]);
        api.recordings.find((item) => item.id === id).protected = value;
        return response({ protected: value });
      };
      if (api.blockProtection) return new Promise((resolve) => { api.finishProtection = () => resolve(finish()); });
      return finish();
    }
    if (url === "/api/diag/checks") {
      return response({ available: true, checks: [
        { id: "power-log", title: "잠자기·깨어남", command: "pmset -g log | grep" },
        { id: "idle", title: "마지막 입력", command: "ioreg -c IOHIDSystem" }] });
    }
    if (url.startsWith("/api/diag/run?")) {
      api.checkRuns.push({ url, options });
      if (api.failCheck) return response({ error: "다른 진단이 실행 중입니다." }, 409);
      return response({ id: "power-log", output: "2026-11-26 18:41:05 Display is turned on", ranAt: "2026-11-26T09:41:10Z", seconds: 1.25 });
    }
    if (url === "/api/status") {
      if (api.blocked) return new Promise((resolve) => { api.release = () => resolve(response({ mediaReachable: api.mediaOnline, monitoring: api.monitoring, recording: api.recording })); });
      return response({ mediaReachable: api.mediaOnline, monitoring: api.monitoring, recording: api.recording });
    }
    throw new Error(`unexpected request ${url}`);
  };
  const context = vm.createContext({ document, fetch, Headers, Intl, URLSearchParams,
    Date: class extends Date { static now() { return api.now; } },
    console: { warn() {} },
    confirm: () => api.confirmUnprotect,
    prompt: () => api.promptAnswer,
    setInterval: (callback) => { api.interval = callback; },
    setTimeout: (callback) => { api.timeout = callback; return 1; },
    clearTimeout: () => { api.timeout = null; },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../gateway/internal/server/web/assets/app.js"), "utf8"), context);
  await flush();
  return {
    elements, api,
    tick: async () => { api.interval(); await flush(); },
    tab: async (view) => { tabs.find((tab) => tab.dataset.view === view).listeners.click(); await flush(); },
    visibility: async (hidden) => { document.hidden = hidden; for (const listener of visibilityListeners) listener(); await flush(); },
  };
}

test("login with capture stopped opens playable recordings, without a broken live iframe", async () => {
  const { elements } = await fixture(false);
  assert.equal(elements.app.hidden, false);
  assert.equal(elements["live-view"].hidden, true);
  assert.equal(elements["recordings-view"].hidden, false);
  assert.equal(elements["live-unavailable"].hidden, false);
  assert.equal(elements["live-player"].src, undefined);
  assert.equal(elements.recordings.children.length, 1);
  const card = elements.recordings.children[0];
  card.querySelector(".recording-summary").listeners.click();
  assert.equal(card.video.src, "/recordings/example.mp4");
});

test("archive cards load small previews, keep MP4 unloaded and offer direct authenticated downloads", async () => {
  const { elements, tab } = await fixture(false);
  const card = elements.recordings.children[0];
  assert.equal(card.video.src, undefined);
  assert.equal(card.image.src, "/api/recordings/example.mp4/thumbnail");
  assert.equal(card.querySelector(".recording-download").href, "/recordings/example.mp4?download=1");
  assert.equal(card.querySelector(".recording-download").download, "example.mp4");
  card.image.listeners.error();
  assert.equal(card.image.hidden, true);
  assert.match(card.querySelector(".thumbnail-placeholder").textContent, /재생 가능/);
  card.querySelector(".recording-summary").listeners.click();
  assert.equal(card.video.src, "/recordings/example.mp4");
  await tab("live");
  assert.equal(card.video.paused, true);
});

test("date search uses inclusive local calendar days, clear resets it, reversed range is rejected", async () => {
  const { elements, api } = await fixture(false);
  elements["recording-from"].value = "2026-03-08";
  elements["recording-to"].value = "2026-03-08";
  elements["recording-filter"].listeners.submit({ preventDefault() {} });
  await flush();
  const query = new URL(api.recordingRequests.at(-1), "https://camera.example").searchParams;
  assert.equal(query.get("from"), new Date("2026-03-08T00:00:00").toISOString());
  assert.equal(query.get("to"), new Date("2026-03-09T00:00:00").toISOString());
  if (Intl.DateTimeFormat().resolvedOptions().timeZone === "America/New_York") {
    assert.equal(new Date(query.get("to")) - new Date(query.get("from")), 23 * 3600000);
  }
  const requests = api.recordingRequests.length;
  elements["recording-from"].value = "2026-03-10";
  elements["recording-filter"].listeners.submit({ preventDefault() {} });
  await flush();
  assert.equal(api.recordingRequests.length, requests);
  assert.match(elements["recording-results"].textContent, /늦습니다/);
  elements["recording-from"].value = "2026-02-30";
  elements["recording-to"].value = "";
  elements["recording-filter"].listeners.submit({ preventDefault() {} });
  await flush();
  assert.equal(api.recordingRequests.length, requests);
  assert.match(elements["recording-results"].textContent, /날짜를 확인/);
  elements["clear-recording-filter"].listeners.click();
  await flush();
  assert.equal(elements["recording-from"].value, "");
  assert.equal(new URL(api.recordingRequests.at(-1), "https://camera.example").searchParams.has("from"), false);
});

test("archive pagination is bounded and a late page response cannot overwrite newer search", async () => {
  const { elements, api } = await fixture(false);
  api.recordings = Array.from({ length: 51 }, (_, i) => ({ ...api.recordings[0], id: `recording-${i}.mp4` }));
  elements["refresh-recordings"].listeners.click();
  await flush();
  assert.equal(elements.recordings.children.length, 50);
  assert.equal(elements["previous-recordings"].disabled, true);
  assert.equal(elements["next-recordings"].disabled, false);
  elements["next-recordings"].listeners.click();
  await flush();
  assert.equal(elements.recordings.children.length, 1);
  assert.equal(elements["next-recordings"].disabled, true);
  assert.equal(elements["previous-recordings"].disabled, false);
  assert.match(elements["recording-page"].textContent, /^2 /);
  api.blockRecordings = true;
  elements["previous-recordings"].listeners.click();
  await flush();
  assert.equal(elements["next-recordings"].disabled, true);
  api.blockRecordings = false;
  elements["recording-from"].value = "2027-01-01";
  elements["recording-filter"].listeners.submit({ preventDefault() {} });
  await flush();
  assert.equal(elements.recordings.children.length, 0);
  api.pendingRecordings[0]();
  await flush();
  assert.equal(elements.recordings.children.length, 0);
  assert.equal(elements["next-recordings"].disabled, true);
  assert.match(elements["recording-results"].textContent, /총 0개/);
});

test("logout releases media and a late archive response cannot restore private cards", async () => {
  const { elements, api } = await fixture(false);
  const old = elements.recordings.children[0];
  old.querySelector(".recording-summary").listeners.click();
  api.blockRecordings = true;
  elements["refresh-recordings"].listeners.click();
  await flush();
  assert.equal(old.video.paused, true);
  assert.equal(old.video.src, undefined);
  assert.equal(old.image.src, undefined);
  await elements.logout.listeners.click();
  api.pendingRecordings[0]();
  await flush();
  assert.equal(elements.recordings.children.length, 0);
  assert.equal(elements.app.hidden, true);
});

test("delete asks first, sends CSRF, stays disabled for protected recordings and refreshes the list", async () => {
  const { elements, api } = await fixture(false);
  api.recordings.push({ id: "keep.mp4", startedAt: "2026-10-21T03:00:00Z", sizeBytes: 2048, url: "/recordings/keep.mp4",
    protected: true, protectionSupported: true, protectionAvailable: true,
    thumbnailURL: "/api/recordings/keep.mp4/thumbnail", downloadURL: "/recordings/keep.mp4?download=1" });
  elements["refresh-recordings"].listeners.click();
  await flush();
  assert.equal(elements.recordings.children.length, 2);
  const protectedCard = elements.recordings.children.find((card) => card.querySelector(".recording-protect").textContent === "보호 해제");
  assert.equal(protectedCard.querySelector(".recording-delete").disabled, true, "a protected recording is unprotected first, as a second look");
  const card = elements.recordings.children.find((item) => item !== protectedCard);
  assert.equal(card.querySelector(".recording-delete").disabled, false);
  api.confirmUnprotect = false;
  await card.querySelector(".recording-delete").listeners.click();
  await flush();
  assert.equal(api.deleteRequests.length, 0, "cancelling the dialog deletes nothing");
  api.confirmUnprotect = true;
  await card.querySelector(".recording-delete").listeners.click();
  await flush();
  assert.equal(api.deleteRequests.length, 1);
  assert.equal(api.deleteRequests[0].url, "/api/recordings/example.mp4");
  assert.equal(api.deleteRequests[0].options.method, "DELETE");
  assert.equal(api.deleteRequests[0].options.headers.get("X-CSRF-Token"), "session-one");
  assert.equal(elements.recordings.children.length, 1, "the list is refreshed without the deleted recording");
  assert.match(elements["protection-message"].textContent, /삭제했습니다/);

  api.recordings.push({ id: "again.mp4", startedAt: "2026-10-22T03:00:00Z", sizeBytes: 512, url: "/recordings/again.mp4",
    protected: false, protectionSupported: true, protectionAvailable: true,
    thumbnailURL: "/api/recordings/again.mp4/thumbnail", downloadURL: "/recordings/again.mp4?download=1" });
  elements["refresh-recordings"].listeners.click();
  await flush();
  api.failDelete = true;
  const failing = elements.recordings.children.find((item) => item.querySelector(".recording-delete").disabled === false);
  await failing.querySelector(".recording-delete").listeners.click();
  await flush();
  assert.equal(elements.recordings.children.length, 2, "a refused delete leaves the card");
  assert.match(elements["protection-message"].textContent, /먼저 보호를 해제하세요/);
});

test("selected and all deletes ask first, skip protected recordings and report what was kept", async () => {
  const { elements, api } = await fixture(false);
  const add = (id, startedAt, protectedNow = false) => api.recordings.push({ id, startedAt, sizeBytes: 100, url: `/recordings/${id}`,
    protected: protectedNow, protectionSupported: true, protectionAvailable: true,
    thumbnailURL: `/api/recordings/${id}/thumbnail`, downloadURL: `/recordings/${id}?download=1` });
  add("b.mp4", "2026-10-21T03:00:00Z");
  add("keep.mp4", "2026-10-22T03:00:00Z", true);
  elements["refresh-recordings"].listeners.click();
  await flush();
  assert.equal(elements["delete-selected"].disabled, true, "nothing selected yet");
  assert.equal(elements["delete-all"].textContent, "전체 삭제");
  const checkOf = (id) => elements.recordings.children.find((card) => card.querySelector(".recording-check").dataset.id === id).querySelector(".recording-check");
  assert.equal(checkOf("keep.mp4").disabled, true, "a protected recording cannot be selected");

  elements["select-page"].checked = true;
  elements["select-page"].listeners.change();
  assert.equal(elements["delete-selected"].textContent, "선택 삭제 (2)");
  api.confirmUnprotect = false;
  elements["delete-selected"].listeners.click();
  await flush();
  assert.equal(api.bulkRequests.length, 0, "cancelling the dialog deletes nothing");
  api.confirmUnprotect = true;
  elements["delete-selected"].listeners.click();
  await flush();
  assert.deepEqual(api.bulkRequests[0].body.ids.sort(), ["b.mp4", "example.mp4"]);
  assert.equal(api.bulkRequests[0].options.headers.get("X-CSRF-Token"), "session-one");
  assert.equal(elements.recordings.children.length, 1, "the list is refreshed without the deleted recordings");
  assert.equal(elements["delete-selected"].textContent, "선택 삭제", "the selection is cleared");

  add("c.mp4", "2026-10-23T03:00:00Z");
  elements["recording-from"].value = "2026-10-23";
  elements["recording-to"].value = "2026-10-23";
  elements["recording-filter"].listeners.submit({ preventDefault() {} });
  await flush();
  assert.equal(elements["delete-all"].textContent, "검색 결과 전체 삭제");
  api.promptAnswer = "아니";
  elements["delete-all"].listeners.click();
  await flush();
  assert.equal(api.bulkRequests.length, 1, "a wrong confirmation word deletes nothing");
  assert.match(elements["protection-message"].textContent, /입력이 달라/);
  api.promptAnswer = "삭제";
  elements["delete-all"].listeners.click();
  await flush();
  const ranged = api.bulkRequests[1].body;
  assert.equal(ranged.all, true);
  assert.ok(ranged.from && ranged.to && !ranged.ids, "delete all sends the searched range, not ids");
  assert.deepEqual(api.recordings.map((item) => item.id), ["keep.mp4"]);

  elements["clear-recording-filter"].listeners.click();
  await flush();
  elements["delete-all"].listeners.click();
  await flush();
  assert.deepEqual(api.bulkRequests[2].body, { all: true });
  assert.match(elements["protection-message"].textContent, /0개 삭제했습니다\. 보호된 녹화 1개는 남겼습니다\./);

  elements["protected-only"].checked = true;
  elements["recording-filter"].listeners.submit({ preventDefault() {} });
  await flush();
  assert.equal(elements["delete-all"].disabled, true, "protected-only lists nothing that can be deleted");
});

test("protect writes explicit state with CSRF, prevents duplicate clicks and survives list refresh", async () => {
  const { elements, api } = await fixture(false);
  api.blockProtection = true;
  let button = elements.recordings.children[0].querySelector(".recording-protect");
  assert.equal(button.disabled, false);
  const saving = button.listeners.click();
  button.listeners.click();
  await flush();
  assert.equal(api.protectionRequests.length, 1);
  const write = api.protectionRequests[0];
  assert.equal(write.options.method, "PUT");
  assert.equal(write.options.headers.get("X-CSRF-Token"), "session-one");
  assert.deepEqual(JSON.parse(write.options.body), { protected: true });
  elements["refresh-recordings"].listeners.click();
  await flush();
  button = elements.recordings.children[0].querySelector(".recording-protect");
  assert.equal(button.disabled, true);
  api.finishProtection();
  await saving;
  await flush();
  button = elements.recordings.children[0].querySelector(".recording-protect");
  assert.equal(button.textContent, "보호 해제");
  assert.equal(button.disabled, false);
  assert.match(elements.recordings.children[0].querySelector(".recording-protection-state").textContent, /보호 중/);
  assert.match(elements["protection-summary"].textContent, /1개 · 1.0 KB/);
});

test("protected-only search and confirmation guard unprotect; cancel never writes", async () => {
  const { elements, api } = await fixture(false);
  await elements.recordings.children[0].querySelector(".recording-protect").listeners.click();
  await flush();
  elements["protected-only"].checked = true;
  elements["recording-filter"].listeners.submit({ preventDefault() {} });
  await flush();
  assert.equal(new URL(api.recordingRequests.at(-1), "https://camera.example").searchParams.get("protected"), "1");
  api.confirmUnprotect = false;
  const count = api.protectionRequests.length;
  await elements.recordings.children[0].querySelector(".recording-protect").listeners.click();
  assert.equal(api.protectionRequests.length, count);
  api.confirmUnprotect = true;
  await elements.recordings.children[0].querySelector(".recording-protect").listeners.click();
  await flush();
  assert.equal(elements.recordings.children.length, 0);
  assert.match(elements["protection-message"].textContent, /해제했습니다/);
  elements["clear-recording-filter"].listeners.click();
  await flush();
  assert.equal(elements["protected-only"].checked, false);
  assert.equal(elements.recordings.children.length, 1);
});

test("failed protection stays unprotected and pending write after logout cannot restore private UI", async () => {
  const { elements, api } = await fixture(false);
  api.failProtection = true;
  await elements.recordings.children[0].querySelector(".recording-protect").listeners.click();
  await flush();
  assert.match(elements["protection-message"].textContent, /저장 실패/);
  assert.equal(elements.recordings.children[0].querySelector(".recording-protect").textContent, "중요 녹화로 보호");
  api.failProtection = false;
  api.blockProtection = true;
  const pending = elements.recordings.children[0].querySelector(".recording-protect").listeners.click();
  await flush();
  await elements.logout.listeners.click();
  api.finishProtection();
  await pending;
  await flush();
  assert.equal(elements.app.hidden, true);
  assert.equal(elements.recordings.children.length, 0);
  assert.equal(elements["protection-message"].textContent, "");
});

test("pending or unreadable protection state disables edits and retention warnings distinguish stale reports", async () => {
  const { elements, api, tick } = await fixture(false);
  api.recordings[0].protectionSupported = false;
  elements["refresh-recordings"].listeners.click();
  await flush();
  assert.equal(elements.recordings.children[0].querySelector(".recording-protect").disabled, true);
  api.recordings[0].protectionSupported = true;
  api.recordings[0].protectionAvailable = false;
  elements["refresh-recordings"].listeners.click();
  await flush();
  assert.equal(elements.recordings.children[0].querySelector(".recording-protect").disabled, true);
  assert.match(elements.recordings.children[0].querySelector(".recording-protection-state").textContent, /확인 불가/);
  api.monitoring = { available: true, fresh: true, state: "stopped", retentionWarning: "공간 부족" };
  await tick();
  assert.equal(elements["retention-warning"].hidden, false);
  assert.match(elements["retention-warning"].textContent, /공간 부족/);
  api.monitoring.fresh = false;
  await tick();
  assert.match(elements["retention-warning"].textContent, /갱신 지연/);
  api.monitoring.retentionWarning = "";
  await tick();
  assert.equal(elements["retention-warning"].hidden, true);
});

test("capture stop switches to archive; capture resume leaves archive playback undisturbed", async () => {
  const { elements, api, tick, tab } = await fixture(true);
  assert.match(elements["live-player"].src, /^\/assets\/live\.html\?quality=/);
  api.mediaOnline = false;
  await tick();
  assert.equal(elements["recordings-view"].hidden, false);
  assert.equal(elements["live-player"].src, undefined);
  api.mediaOnline = true;
  await tick();
  assert.equal(elements["recordings-view"].hidden, false);
  assert.equal(elements["live-unavailable"].hidden, true);
  assert.equal(elements["live-player"].src, undefined);
  await tab("live");
  assert.match(elements["live-player"].src, /^\/assets\/live\.html\?quality=/);
});

test("opening recordings stops the live iframe and polling does not reopen it", async () => {
  const { elements, tab, tick } = await fixture(true);
  await tab("recordings");
  await tick();
  assert.equal(elements["live-player"].src, undefined);
  assert.equal(elements["recordings-view"].hidden, false);
});

test("a status response arriving after logout cannot restart live video", async () => {
  const { elements, api, tick } = await fixture(true);
  api.blocked = true;
  await tick();
  assert.equal(typeof api.release, "function");
  await elements.logout.listeners.click();
  api.release();
  await flush();
  assert.equal(elements.app.hidden, true);
  assert.equal(elements["login-panel"].hidden, false);
  assert.equal(elements["live-player"].src, undefined);
});

test("health distinguishes real frames, planned rest, stalls and stale app data", async () => {
  const { elements, api, tick } = await fixture(true);
  assert.equal(elements["monitor-state"].textContent, "상태 확인 불가");
  api.monitoring = { available: true, fresh: true, state: "running", frameState: "receiving", expectingFrames: true,
    detail: "감시 중", captureFPS: 14.9, lastFrameAt: "2026-10-20T05:00:00Z", diskFreeBytes: 1073741824,
    watchdogRecoveries: 0 };
  await tick();
  assert.equal(elements["monitor-state"].textContent, "새 프레임 수신 중");
  assert.equal(elements["capture-fps"].textContent, "14.9 fps");
  assert.equal(elements["disk-free"].textContent, "1.0 GB");
  assert.notEqual(elements["last-frame"].textContent, "—");
  api.monitoring.state = "scheduledRest";
  api.monitoring.frameState = "inactive";
  api.monitoring.expectingFrames = false;
  await tick();
  assert.equal(elements["monitor-state"].textContent, "예약 휴식 중");
  assert.equal(elements["capture-fps"].textContent, "—");
  api.monitoring.state = "running";
  api.monitoring.expectingFrames = true;
  api.monitoring.frameState = "stalled";
  await tick();
  assert.match(elements["monitor-state"].textContent, /프레임 정지/);
  api.monitoring.fresh = false;
  await tick();
  assert.equal(elements["monitor-state"].textContent, "상태 갱신 지연");
  assert.equal(elements["capture-fps"].textContent, "—");
});

test("quality choices reconnect only the live view and cannot load media after logout", async () => {
  const { elements, tab } = await fixture(true);
  elements["live-quality"].value = "low";
  elements["live-quality"].listeners.change();
  await flush();
  assert.match(elements["live-player"].src, /quality=low/);
  await tab("recordings");
  elements["live-quality"].value = "original";
  elements["live-quality"].listeners.change();
  await flush();
  assert.equal(elements["live-player"].src, undefined);
  await tab("live");
  assert.match(elements["live-player"].src, /quality=original/);
  await elements.logout.listeners.click();
  elements["live-quality"].listeners.change();
  await flush();
  assert.equal(elements["live-player"].src, undefined);
});

const standby = (overrides = {}) => ({ available: true, fresh: true, liveStandby: true, state: "standby", frameState: "inactive",
  expectingFrames: false, detail: "원격 대기", captureMode: "off", ...overrides });

test("with standby on, login stays on live, asks for the camera with CSRF and waits instead of opening recordings", async () => {
  const { elements, api } = await fixture(false, { monitoring: standby() });
  assert.equal(elements["live-view"].hidden, false);
  assert.equal(elements["recordings-view"].hidden, true);
  assert.equal(elements["live-unavailable"].hidden, true);
  assert.equal(elements["live-player"].src, undefined);
  assert.equal(elements["live-waiting"].hidden, false);
  assert.match(elements["live-waiting"].textContent, /카메라 켜는 중/);
  assert.equal(api.demands.length, 1);
  assert.equal(api.demands[0].method, "POST");
  assert.equal(api.demands[0].headers.get("X-CSRF-Token"), "session-one");
  assert.equal(elements["recording-mode"].textContent, "꺼짐");
});

test("video loads only once real frames arrive, then polling keeps it through a brief status change", async () => {
  const { elements, api, tick } = await fixture(false, { monitoring: standby() });
  api.mediaOnline = true;
  api.monitoring = standby({ state: "starting" });
  await tick();
  assert.equal(elements["live-player"].src, undefined, "the media server alone does not mean the camera is publishing");
  api.monitoring = standby({ state: "running", frameState: "receiving", expectingFrames: true, captureMode: "live", captureFPS: 15 });
  await tick();
  assert.match(elements["live-player"].src, /^\/assets\/live\.html\?quality=/);
  assert.equal(elements["live-waiting"].hidden, true);
  assert.equal(elements["monitor-state"].textContent, "새 프레임 수신 중");
  const loaded = elements["live-player"].src;
  api.monitoring = standby({ state: "running", frameState: "stalled", expectingFrames: true, captureMode: "live" });
  await tick();
  assert.equal(elements["live-player"].src, loaded, "a playing stream must not be torn down by one stale status");
});

test("the recording cell tells remote recording from live viewing", async () => {
  const { elements, api, tick } = await fixture(false, { monitoring: standby() });
  api.mediaOnline = true;
  const running = (captureMode) => standby({ state: "running", frameState: "receiving", expectingFrames: true, captureMode, captureFPS: 15 });
  api.monitoring = running("timed");
  await tick();
  assert.equal(elements["recording-mode"].textContent, "켜짐 · 원격");
  api.monitoring = running("live");
  await tick();
  assert.equal(elements["recording-mode"].textContent, "꺼짐");
});

test("the sound cell reports on, a missing microphone permission, and off", async () => {
  const { elements, api, tick } = await fixture(false, { monitoring: standby() });
  const running = (audio, audioDetail) => standby({ state: "running", frameState: "receiving", expectingFrames: true, captureMode: "live", captureFPS: 15, audio, audioDetail });
  api.mediaOnline = true;
  api.monitoring = running("on");
  await tick();
  assert.equal(elements["audio-state"].textContent, "켜짐");
  api.monitoring = running("unavailable", "마이크 권한 필요");
  await tick();
  assert.equal(elements["audio-state"].textContent, "없음 · 마이크 권한 필요");
  api.monitoring = running("off");
  await tick();
  assert.equal(elements["audio-state"].textContent, "꺼짐 (설정)");
  api.monitoring = standby();
  await tick();
  assert.equal(elements["audio-state"].textContent, "—");
  assert.equal(elements["slim-state"].textContent, "꺼짐");
  api.monitoring = standby({ slimMode: true, slimDetail: "마지막 입력 2분 전 · 입력 없이 8분 더 지나면 잠듦" });
  await tick();
  assert.equal(elements["slim-state"].textContent, "마지막 입력 2분 전 · 입력 없이 8분 더 지나면 잠듦", "the owner sees why the Mac is still awake");
});

test("remote recording starts for the chosen hours, shows the remaining time from the app's view, and stops on demand", async () => {
  const { elements, api, tick } = await fixture(false, { monitoring: standby() });
  api.now = Date.UTC(2026, 10, 8, 9, 0, 0);
  assert.equal(elements["record-start"].hidden, false);
  assert.equal(elements["record-stop"].hidden, true);
  assert.equal(elements["record-state"].textContent, "");
  elements["record-hours"].value = "4";
  await elements["record-start"].listeners.click();
  await flush();
  assert.equal(api.recordingStarts.length, 1);
  assert.equal(api.recordingStarts[0].method, "POST");
  assert.equal(JSON.parse(api.recordingStarts[0].body).hours, 4);
  assert.equal(api.recordingStarts[0].headers.get("X-CSRF-Token"), "session-one");
  assert.equal(elements["record-start"].hidden, true, "one request at a time");
  assert.equal(elements["record-stop"].hidden, false);
  assert.match(elements["record-state"].textContent, /^녹화 요청됨/, "the app has not confirmed yet");
  assert.match(elements["record-state"].textContent, /남은 4시간/);
  // The app confirms through its status file; this page is no longer needed for the recording.
  api.mediaOnline = true;
  api.monitoring = standby({ state: "running", frameState: "receiving", expectingFrames: true, captureMode: "timed", captureFPS: 15 });
  api.now += 10 * 60 * 1000;
  await tick();
  assert.match(elements["record-state"].textContent, /^원격 녹화 중/);
  assert.match(elements["record-state"].textContent, /남은 3시간 50분/);
  assert.equal(elements["recording-mode"].textContent, "켜짐 · 원격");
  await elements["record-stop"].listeners.click();
  await flush();
  assert.equal(api.recordingStops.length, 1);
  assert.equal(api.recordingStops[0].headers.get("X-CSRF-Token"), "session-one");
  assert.equal(elements["record-start"].hidden, false);
  assert.equal(elements["record-stop"].hidden, true);
  assert.equal(elements["record-state"].textContent, "");
});

test("a recording already running is shown after a fresh login, and a rejected request keeps the button usable", async () => {
  const { elements, api } = await fixture(false, { monitoring: standby({ state: "running", frameState: "receiving", expectingFrames: true, captureMode: "timed" }) });
  // fixture() fetches the status before this test can set api.recording, so log in again.
  api.recording = { until: "2026-11-08T13:00:00Z", hours: 4, requestedAt: "2026-11-08T09:00:00Z" };
  api.now = Date.UTC(2026, 10, 8, 12, 30, 0);
  api.mediaOnline = true;
  elements["reload-live"].listeners.click();
  await flush();
  assert.equal(elements["record-stop"].hidden, false, "another device started it; this page must be able to stop it");
  assert.match(elements["record-state"].textContent, /^원격 녹화 중.*남은 30분/);

  const fresh = await fixture(false, { monitoring: standby() });
  fresh.api.failRecording = true;
  fresh.elements["record-hours"].value = "4";
  await fresh.elements["record-start"].listeners.click();
  await flush();
  assert.equal(fresh.elements["record-start"].hidden, false);
  assert.equal(fresh.elements["record-start"].disabled, false);
  assert.match(fresh.elements["record-state"].textContent, /녹화 시작 실패 · 녹화 시간은 1~24시간이어야 합니다\./);
  fresh.elements["record-hours"].value = "";
  await fresh.elements["record-start"].listeners.click();
  await flush();
  assert.equal(fresh.api.recordingStarts.length, 1, "an empty choice is refused before any request");
  assert.match(fresh.elements["record-state"].textContent, /시간을 고르세요/);
});

test("while the camera starts the page rechecks quickly, and a dead camera is reported instead of waiting silently", async () => {
  const { elements, api, tick } = await fixture(false, { monitoring: standby() });
  assert.equal(typeof api.timeout, "function");
  api.now += 7000;
  await tick();
  assert.match(elements["live-waiting"].textContent, /카메라 켜는 중… 7초/, "the viewer is asked to time the start, so show the seconds");
  api.now += 39000;
  await tick();
  assert.match(elements["live-waiting"].textContent, /늦어지고/);
  api.monitoring = standby({ state: "failed", detail: "오류 — 카메라 권한이 필요합니다." });
  await tick();
  assert.match(elements["live-waiting"].textContent, /켜지 못했습니다 · 카메라 권한이 필요합니다\. · .*다시 시도/);
  assert.equal(elements["monitor-detail"].textContent, "오류 — 카메라 권한이 필요합니다.");
});

test("the camera lease is renewed in the background and on the debug tab, not on recordings", async () => {
  const { api, tick, tab, visibility, elements } = await fixture(false, { monitoring: standby() });
  assert.equal(api.demands.length, 1);
  await tick();
  assert.equal(api.demands.length, 2);
  await tab("recordings");
  assert.equal(elements["live-waiting"].hidden, true);
  await tick();
  assert.equal(api.demands.length, 2, "the recordings tab must let the camera turn off");
  await tab("live");
  assert.equal(api.demands.length, 3);
  await visibility(true);
  const demandsWhenHidden = api.demands.length;
  await tick();
  assert.equal(api.demands.length, demandsWhenHidden + 1, "a minimized window keeps the camera on");
  await visibility(false);
  await tab("debug");
  const demandsOnDebug = api.demands.length;
  await tick();
  assert.equal(api.demands.length, demandsOnDebug + 1, "the debug tab keeps the camera on");
  await elements.logout.listeners.click();
  await flush();
  const demandsAtLogout = api.demands.length;
  await tick();
  assert.equal(api.demands.length, demandsAtLogout, "logout must stop renewing");
});

test("the debug tab lists the gateway's checks and runs one by ID with CSRF", async () => {
  const { api, tab, elements } = await fixture(false, { monitoring: standby() });
  await tab("debug");
  assert.equal(elements["debug-view"].hidden, false);
  assert.equal(elements["live-view"].hidden, true);
  const buttons = elements["debug-checks"].children;
  assert.deepEqual(buttons.map((button) => button.textContent), ["잠자기·깨어남", "마지막 입력"]);
  await buttons[0].listeners.click();
  await flush();
  assert.equal(api.checkRuns.length, 1);
  assert.equal(api.checkRuns[0].url, "/api/diag/run?id=power-log");
  assert.equal(api.checkRuns[0].options.method, "POST");
  assert.ok(api.checkRuns[0].options.headers.get("X-CSRF-Token"));
  assert.equal(elements["debug-command"].textContent, "pmset -g log | grep");
  assert.equal(elements["debug-output"].hidden, false);
  assert.match(elements["debug-output"].textContent, /Display is turned on/);
  assert.match(elements["debug-state"].textContent, /1\.3초 걸림/);
  assert.equal(buttons[0].disabled, false);
  api.failCheck = true;
  await buttons[1].listeners.click();
  await flush();
  assert.equal(elements["debug-output"].hidden, true);
  assert.match(elements["debug-state"].textContent, /마지막 입력: 다른 진단이 실행 중입니다/);
  await tab("live");
  await tab("debug");
  assert.equal(elements["debug-checks"].children.length, 2, "the list loads once");
});

test("a failed demand does not break the page, and standby off keeps the old archive fallback", async () => {
  const { elements, api, tick } = await fixture(false, { monitoring: standby() });
  api.failDemand = true;
  await tick();
  assert.equal(elements.app.hidden, false);
  assert.equal(elements["live-waiting"].hidden, false);
  const off = await fixture(false, { monitoring: standby({ liveStandby: false, state: "stopped" }) });
  assert.equal(off.elements["recordings-view"].hidden, false);
  assert.equal(off.elements["live-unavailable"].hidden, false);
  assert.equal(off.elements["live-waiting"].hidden, true);
});

test("stale app status is not trusted to wake the camera", async () => {
  const { elements } = await fixture(false, { monitoring: standby({ fresh: false }) });
  assert.equal(elements["recordings-view"].hidden, false);
  assert.equal(elements["live-waiting"].hidden, true);
  assert.equal(elements["recording-mode"].textContent, "—");
});
