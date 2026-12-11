import "./style.css";
import { Recorder, activation, rateStats, type MotionSample, type OrientationSample } from "./recorder";
import { buzzFeatures, relativeRotation, sampleMatrix, tiltComponents, tiltFeatures, tremorFeatures, type Direction } from "./analysis";

const TILT_THRESHOLD_DEG = 20;
const TILT_HOLD_MS = 250;
const POST_BUZZ_RECORD_MS = 1200;
const NO_SENSOR_SKIP_MS = 3000;
const SETTLE_MIN_MS = 1500;
const SETTLE_MAX_MS = 3000;
const SETTLE_WINDOW_MS = 200;
const SETTLE_MAX_DEG = 2;
const TAP_JOLT_MS = 300;
const CHECK_DRAW_FALLBACK_MS = 1200;
const PLACE_FLAT_MAX_DEG = 10;
const PLACE_STILL_GYRO_DEG_S = 3;
const PLACE_STILL_ACC_DELTA = 0.3;
const PLACE_HOLD_MS = 1000;
const PLACE_SKIP_MS = 10000;

const app = document.querySelector<HTMLElement>("#app")!;
const rand = (min: number, max: number) => min + Math.random() * (max - min);
const randInt = (min: number, max: number) => Math.floor(rand(min, max + 1));
const pick = <T,>(items: T[]): T => items[randInt(0, items.length - 1)];
const now = () => performance.now();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const TILT_TEXT: Record<Direction, { arrow: string; text: string }> = {
  left: { arrow: "⬅️", text: "Tilt your phone to the left" },
  right: { arrow: "➡️", text: "Tilt your phone to the right" },
  forward: { arrow: "⬆️", text: "Tilt the top of your phone away from you" },
  back: { arrow: "⬇️", text: "Tilt the top of your phone toward you" },
};

interface RunLog {
  schema: string;
  sessionId: string;
  startedAt: string;
  timeOrigin: number;
  device: Record<string, unknown>;
  permissions: Record<string, string>;
  steps: { name: string; startT: number; endT?: number; detail?: unknown }[];
  tilt?: Record<string, unknown>;
  tap?: Record<string, unknown>;
  place?: Record<string, unknown>;
  vibration?: Record<string, unknown>;
  result?: Record<string, unknown>;
  summary?: Record<string, unknown>;
  features?: Record<string, unknown>;
  recorder?: unknown;
}

let recorder: Recorder;
let log: RunLog;

function step(name: string, detail?: unknown) {
  const t = now();
  const prev = log.steps[log.steps.length - 1];
  if (prev && prev.endT === undefined) prev.endT = t;
  log.steps.push({ name, startT: t, detail });
}

async function collectDevice(): Promise<Record<string, unknown>> {
  const nav = navigator as Navigator & {
    deviceMemory?: number;
    connection?: { effectiveType?: string; rtt?: number; downlink?: number };
    userAgentData?: { brands: unknown; mobile: boolean; platform: string; getHighEntropyValues(h: string[]): Promise<unknown> };
  };
  let uaHigh: unknown = null;
  try {
    uaHigh = await nav.userAgentData?.getHighEntropyValues(["model", "platformVersion", "architecture", "bitness", "fullVersionList"]);
  } catch (err) {
    uaHigh = { error: String(err) };
  }
  return {
    userAgent: nav.userAgent,
    userAgentData: nav.userAgentData ? { brands: nav.userAgentData.brands, mobile: nav.userAgentData.mobile, platform: nav.userAgentData.platform } : null,
    userAgentHighEntropy: uaHigh,
    webdriver: nav.webdriver,
    language: nav.language,
    languages: nav.languages,
    hardwareConcurrency: nav.hardwareConcurrency,
    deviceMemory: nav.deviceMemory ?? null,
    maxTouchPoints: nav.maxTouchPoints,
    connection: nav.connection ? { effectiveType: nav.connection.effectiveType, rtt: nav.connection.rtt, downlink: nav.connection.downlink } : null,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    isSecureContext,
    screen: { w: screen.width, h: screen.height, availW: screen.availWidth, availH: screen.availHeight, colorDepth: screen.colorDepth, orientation: screen.orientation?.type },
    viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
    media: {
      pointerCoarse: matchMedia("(pointer: coarse)").matches,
      hoverNone: matchMedia("(hover: none)").matches,
      reducedMotion: matchMedia("(prefers-reduced-motion: reduce)").matches,
    },
    apis: {
      vibrate: "vibrate" in navigator,
      deviceMotionEvent: "DeviceMotionEvent" in window,
      deviceOrientationEvent: "DeviceOrientationEvent" in window,
      userActivation: "userActivation" in navigator,
      accelerometer: "Accelerometer" in window,
      linearAccelerationSensor: "LinearAccelerationSensor" in window,
      gyroscope: "Gyroscope" in window,
    },
  };
}

async function requestPermissions(): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  const ask = async (name: string, ctor: unknown) => {
    const fn = (ctor as { requestPermission?: () => Promise<string> } | undefined)?.requestPermission;
    if (typeof fn !== "function") {
      result[name] = "not-required";
      return;
    }
    try {
      result[name] = await fn.call(ctor);
    } catch (err) {
      result[name] = `error: ${String(err)}`;
    }
  };
  await ask("deviceMotion", (window as unknown as Record<string, unknown>).DeviceMotionEvent);
  await ask("deviceOrientation", (window as unknown as Record<string, unknown>).DeviceOrientationEvent);
  for (const name of ["accelerometer", "gyroscope"]) {
    try {
      const status = await navigator.permissions.query({ name: name as PermissionName });
      result[`query:${name}`] = status.state;
    } catch (err) {
      result[`query:${name}`] = `error: ${String(err)}`;
    }
  }
  return result;
}

function renderIntro() {
  app.innerHTML = `
    <section class="screen center">
      <div class="logo">🍓</div>
      <h1>HumanPulse demo</h1>
      <p class="muted">Tilt, tap the strawberry, put the phone on a table, feel the buzz. Every run saves a detailed log to your PC.</p>
      <button id="start" class="primary">Start</button>
      <p class="muted small">Start with the phone in your hand. You'll need a table nearby for the last step.</p>
    </section>`;
  app.querySelector("#start")!.addEventListener("click", (e) => void start(e as MouseEvent), { once: true });
}

async function start(e: MouseEvent) {
  recorder?.stop();
  recorder = new Recorder();
  log = {
    schema: "human-pulse-demo/2",
    sessionId: crypto.randomUUID(),
    startedAt: new Date().toISOString(),
    timeOrigin: performance.timeOrigin,
    device: {},
    permissions: {},
    steps: [],
  };
  step("start", { isTrusted: e.isTrusted, activation: activation() });
  log.permissions = await requestPermissions();
  recorder.start();
  log.device = await collectDevice();
  runTilt();
}


function runTilt() {
  const direction = pick<Direction>(["left", "right", "forward", "back"]);
  step("tilt", { direction });
  const { arrow, text } = TILT_TEXT[direction];
  app.innerHTML = `
    <section class="screen center">
      <div class="step-label">Step 1 of 3</div>
      <div class="settle" id="settle">
        <svg class="settle-ring" viewBox="0 0 52 52" aria-hidden="true">
          <circle class="settle-track" cx="26" cy="26" r="24" />
          <circle class="settle-progress" cx="26" cy="26" r="24" />
        </svg>
        <span class="settle-hand">✋</span>
      </div>
      <div class="arrow hidden" id="arrow">${arrow}</div>
      <h2 class="big" id="tilt-text">Hold your phone steady</h2>
      <div class="meter hidden" id="meter"><div class="fill" id="fill"></div></div>
      <p class="muted" id="tilt-status">The arrow appears in a moment</p>
      <button id="skip" class="ghost hidden">No tilt sensor found. Skip</button>
    </section>`;
  const fill = app.querySelector<HTMLElement>("#fill")!;
  const status = app.querySelector<HTMLElement>("#tilt-status")!;
  const skip = app.querySelector<HTMLButtonElement>("#skip")!;
  const startedAt = now();
  const settling: { t: number; mat: number[] }[] = [];
  let baseline: { t: number; settled: boolean; sample: OrientationSample; mat: number[] } | null = null;
  let aboveSince: number | null = null;
  let peak = 0;
  let done = false;

  const finish = (outcome: "reached" | "skipped", sample?: OrientationSample) => {
    if (done) return;
    done = true;
    recorder.onOrientation = null;
    clearTimeout(skipTimer);
    log.tilt = {
      direction,
      thresholdDeg: TILT_THRESHOLD_DEG,
      holdMs: TILT_HOLD_MS,
      outcome,
      method: "relative rotation in device frame from deviceorientation matrix",
      baseline: baseline ? { t: baseline.t, settled: baseline.settled, settleMs: Number((baseline.t - startedAt).toFixed(1)), sample: baseline.sample } : null,
      peakProgressDeg: Number(peak.toFixed(2)),
      reachedSample: sample ?? null,
      durationMs: Number((now() - startedAt).toFixed(1)),
    };
    if (outcome === "reached") navigator.vibrate?.(30);
    runTap();
  };

  const skipTimer = setTimeout(() => {
    if (!baseline) skip.classList.remove("hidden");
  }, NO_SENSOR_SKIP_MS);
  skip.addEventListener("click", () => finish("skipped"), { once: true });

  recorder.onOrientation = (s) => {
    const mat = sampleMatrix(s);
    if (!mat) return;
    if (!baseline) {
      settling.push({ t: s.t, mat });
      const elapsed = s.t - startedAt;
      const recent = settling.filter((p) => p.t >= s.t - SETTLE_WINDOW_MS);
      const spread = Math.max(...recent.map((p) => Math.hypot(...relativeRotation(p.mat, mat))));
      const settled = elapsed >= SETTLE_MIN_MS && recent[0].t <= s.t - SETTLE_WINDOW_MS * 0.8 && spread <= SETTLE_MAX_DEG;
      if (settled || elapsed >= SETTLE_MAX_MS) {
        baseline = { t: s.t, settled, sample: s, mat };
        app.querySelector("#settle")!.classList.add("hidden");
        app.querySelector("#arrow")!.classList.remove("hidden");
        app.querySelector("#tilt-text")!.textContent = text;
        app.querySelector("#meter")!.classList.remove("hidden");
        status.textContent = "Go!";
      }
      return;
    }
    const progress = tiltComponents(relativeRotation(baseline.mat, mat), direction).main;
    peak = Math.max(peak, progress);
    fill.style.width = `${Math.max(0, Math.min(1, progress / TILT_THRESHOLD_DEG)) * 100}%`;
    if (progress >= TILT_THRESHOLD_DEG) {
      aboveSince ??= s.t;
      if (s.t - aboveSince >= TILT_HOLD_MS) finish("reached", s);
    } else {
      aboveSince = null;
    }
  };
}

function randomPattern(): number[] {
  return [randInt(400, 600), randInt(250, 400), randInt(400, 600)];
}

function runTap() {
  step("tap");
  app.innerHTML = `
    <section class="screen">
      <div class="top">
        <div class="step-label">Step 2 of 3</div>
        <h2>Tap the strawberry</h2>
      </div>
      <button id="berry" class="berry" aria-label="Strawberry">🍓</button>
    </section>`;
  const berry = app.querySelector<HTMLButtonElement>("#berry")!;
  const xPct = rand(15, 85);
  const yPct = rand(35, 85);
  berry.style.left = `${xPct}%`;
  berry.style.top = `${yPct}%`;
  recorder.isTarget = (el) => el === berry;
  const shownAt = now();
  let downOnBerry: number | null = null;
  let misses = 0;
  let triggered = false;

  const onMiss = (e: PointerEvent) => {
    if (e.target !== berry) misses++;
  };
  document.addEventListener("pointerdown", onMiss);

  berry.addEventListener("pointerdown", (e) => {
    downOnBerry = e.pointerId;
  });
  berry.addEventListener("pointerup", (e) => {
    if (downOnBerry !== e.pointerId) return;
    if (triggered) {
      log.tap!.extraTaps = ((log.tap!.extraTaps as number) ?? 0) + 1;
      return;
    }
    triggered = true;
    document.removeEventListener("pointerdown", onMiss);
    const rect = berry.getBoundingClientRect();
    const tapT = now();
    log.tap = {
      t: tapT,
      positionPct: { x: Number(xPct.toFixed(2)), y: Number(yPct.toFixed(2)) },
      rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height },
      tapPoint: { x: e.clientX, y: e.clientY },
      offsetFromCenter: { x: Number((e.clientX - (rect.x + rect.width / 2)).toFixed(2)), y: Number((e.clientY - (rect.y + rect.height / 2)).toFixed(2)) },
      reactionMs: Number((tapT - shownAt).toFixed(1)),
      misses,
      isTrusted: e.isTrusted,
      pointerType: e.pointerType,
      activation: activation(),
    };
    runPlace(tapT);
  });
}

function runPlace(tapT: number) {
  step("place");
  app.innerHTML = `
    <section class="screen center">
      <div class="step-label">Step 3 of 3</div>
      <div class="arrow">📱</div>
      <h2 class="big">Put your phone flat on a table</h2>
      <div class="meter"><div class="fill" id="fill"></div></div>
      <p class="muted" id="place-status">Waiting until it's flat and still…</p>
      <button id="skip" class="ghost hidden">Can't put it down? Skip</button>
    </section>`;
  const fill = app.querySelector<HTMLElement>("#fill")!;
  const status = app.querySelector<HTMLElement>("#place-status")!;
  const skip = app.querySelector<HTMLButtonElement>("#skip")!;
  const shownAt = now();
  let prev: MotionSample | null = null;
  let stillSince: number | null = null;
  let firstFlatAt: number | null = null;
  let done = false;

  const finish = (outcome: "flat" | "skipped", last?: { flatDeg: number; gyro: number | null }) => {
    if (done) return;
    done = true;
    recorder.onMotion = null;
    clearTimeout(skipTimer);
    const placedAt = now();
    log.place = {
      outcome,
      flatMaxDeg: PLACE_FLAT_MAX_DEG,
      stillGyroDegS: PLACE_STILL_GYRO_DEG_S,
      stillAccDelta: PLACE_STILL_ACC_DELTA,
      holdMs: PLACE_HOLD_MS,
      placedAt,
      tapToPlacedMs: Number((placedAt - tapT).toFixed(1)),
      firstFlatMs: firstFlatAt == null ? null : Number((firstFlatAt - shownAt).toFixed(1)),
      flatDegAtPlaced: last ? Number(last.flatDeg.toFixed(2)) : null,
      gyroAtPlacedDegS: last?.gyro == null ? null : Number(last.gyro.toFixed(3)),
    };
    void runCheckThenBuzz(tapT, outcome);
  };

  const skipTimer = setTimeout(() => skip.classList.remove("hidden"), PLACE_SKIP_MS);
  skip.addEventListener("click", () => finish("skipped"), { once: true });

  recorder.onMotion = (m) => {
    const g = m.accG;
    const p = prev?.accG;
    prev = m;
    if (!g || g.x == null || g.y == null || g.z == null) return;
    const norm = Math.hypot(g.x, g.y, g.z);
    if (!norm) return;
    const flatDeg = Math.acos(Math.max(-1, Math.min(1, g.z / norm))) / (Math.PI / 180);
    const gyro = m.rot ? Math.hypot(m.rot.alpha ?? 0, m.rot.beta ?? 0, m.rot.gamma ?? 0) : null;
    const delta = p && p.x != null && p.y != null && p.z != null ? Math.hypot(g.x - p.x, g.y - p.y, g.z - p.z) : Infinity;
    const flat = flatDeg <= PLACE_FLAT_MAX_DEG;
    if (flat) firstFlatAt ??= m.t;
    const still = flat && (gyro == null || gyro <= PLACE_STILL_GYRO_DEG_S) && delta <= PLACE_STILL_ACC_DELTA;
    if (still) {
      stillSince ??= m.t;
      const progress = (m.t - stillSince) / PLACE_HOLD_MS;
      fill.style.width = `${Math.min(1, progress) * 100}%`;
      status.textContent = "Keep it still…";
      if (progress >= 1) finish("flat", { flatDeg, gyro });
    } else {
      stillSince = null;
      fill.style.width = "0%";
      status.textContent = flat ? "Waiting until it's still…" : "Waiting until it's flat and still…";
    }
  };
}

function placementFeatures(tapT: number, placedAt: number) {
  const m = recorder.motion.filter((s) => s.t >= tapT && s.t <= placedAt);
  const gyro = m.map((s) => (s.rot ? Math.hypot(s.rot.alpha ?? 0, s.rot.beta ?? 0, s.rot.gamma ?? 0) : 0));
  const lin = m.map((s) => (s.acc && s.acc.x != null && s.acc.y != null && s.acc.z != null ? Math.hypot(s.acc.x, s.acc.y, s.acc.z) : 0));
  const r2 = (v: number) => Number(v.toFixed(3));
  return {
    samples: m.length,
    durationMs: r2(placedAt - tapT),
    peakGyroDegS: m.length ? r2(Math.max(...gyro)) : null,
    peakLinearAcc: m.length ? r2(Math.max(...lin)) : null,
  };
}

function waitForCheckDrawn(mark: Element): Promise<"animationend" | "timeout"> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), CHECK_DRAW_FALLBACK_MS);
    mark.addEventListener(
      "animationend",
      () => {
        clearTimeout(timer);
        resolve("animationend");
      },
      { once: true },
    );
  });
}

async function runCheckThenBuzz(tapT: number, placed: "flat" | "skipped") {
  step("check");
  const checkStart = now();
  log.result = { outcome: "verified", note: "Demo only: data is recorded, nothing is scored yet." };
  app.innerHTML = `
    <section class="screen center">
      <svg class="check" viewBox="0 0 52 52" aria-hidden="true">
        <circle class="check-circle" cx="26" cy="26" r="24" />
        <path class="check-mark" d="M14 27 L22.5 35.5 L39 17" />
      </svg>
      <h1 class="verified">Verified</h1>
      <p class="muted small" id="phase">${placed === "flat" ? "Leave it on the table…" : "Hold still…"}</p>
      <div id="details" class="details hidden">
        <dl class="stats" id="stats"></dl>
        <p class="muted small" id="save-status">Saving log to your PC…</p>
        <div class="row">
          <button id="again" class="primary">Run again</button>
          <button id="download" class="ghost">Download log</button>
        </div>
      </div>
    </section>`;
  const drawnBy = await waitForCheckDrawn(app.querySelector(".check-mark")!);

  step("buzz");
  const pattern = randomPattern();
  const activationAtCall = activation();
  const calledAt = now();
  const accepted = typeof navigator.vibrate === "function" ? navigator.vibrate(pattern) : null;
  const total = pattern.reduce((a, b) => a + b, 0);
  log.vibration = { pattern, patternMs: total, calledAt, accepted, activationAtCall, tapToBuzzMs: Number((calledAt - tapT).toFixed(1)), checkDrawnBy: drawnBy };
  await sleep(total + POST_BUZZ_RECORD_MS);
  log.vibration.recordUntil = now();

  step("done");
  const stillStart = checkStart + TAP_JOLT_MS;
  log.summary = summarize();
  log.features = {
    place: placementFeatures(tapT, (log.place as { placedAt: number }).placedAt),
    tilt:
      log.tilt?.outcome === "reached" && (log.tilt.baseline as { t: number } | null)
        ? tiltFeatures({
            orientation: recorder.orientation,
            motion: recorder.motion,
            baseline: sampleMatrix((log.tilt.baseline as { sample: OrientationSample }).sample)!,
            baselineT: (log.tilt.baseline as { t: number }).t,
            reachT: (log.tilt.reachedSample as OrientationSample).t,
            direction: log.tilt.direction as Direction,
            thresholdDeg: TILT_THRESHOLD_DEG,
          })
        : null,
    buzz: buzzFeatures(recorder.motion, pattern, calledAt, stillStart, POST_BUZZ_RECORD_MS),
    tremor: {
      still: tremorFeatures(recorder.motion, stillStart, calledAt),
      afterBuzz: tremorFeatures(recorder.motion, calledAt + total + 200, calledAt + total + POST_BUZZ_RECORD_MS),
    },
  };
  showDetails();
}

function summarize() {
  const sensors = Object.fromEntries(
    Object.entries(recorder.genericSensors).map(([k, v]) => [k, { error: v.error ?? null, ...rateStats(v.samples.map((s) => s.t)) }]),
  );
  return {
    deviceMotion: rateStats(recorder.motion.map((s) => s.t)),
    reportedIntervalMs: recorder.motion[0]?.interval ?? null,
    deviceOrientation: rateStats(recorder.orientation.map((s) => s.t)),
    genericSensors: sensors,
  };
}

function showDetails() {
  const s = log.summary as ReturnType<typeof summarize>;
  const f = log.features as { tilt: ReturnType<typeof tiltFeatures> | null; buzz: ReturnType<typeof buzzFeatures> };
  const tilt = f.tilt && "reachMs" in f.tilt ? f.tilt : null;
  const fmt = (v: number | null | undefined, unit: string) => (v == null ? "n/a" : `${v}${unit}`);
  app.querySelector("#stats")!.innerHTML = `
    <dt>Motion sample rate</dt><dd>${fmt(s.deviceMotion.meanHz, " Hz")}</dd>
    <dt>On table</dt><dd>${log.place?.outcome === "flat" ? "yes" : "skipped"}</dd>
    <dt>Buzz vs still</dt><dd>${fmt(f.buzz.onToStill, "×")}</dd>
    <dt>Buzz pattern match</dt><dd>${fmt(f.buzz.patternMatch.r, "")}</dd>
    <dt>Tilt overshoot</dt><dd>${fmt(tilt?.overshootDeg, "°")}</dd>
    <dt>Tilt side drift</dt><dd>${fmt(tilt?.offAxisMaxDeg, "°")}</dd>`;
  app.querySelector("#phase")!.textContent = "Demo only: nothing is scored yet.";
  app.querySelector("#details")!.classList.remove("hidden");
  app.querySelector("#again")!.addEventListener("click", (e) => void start(e as MouseEvent), { once: true });
  app.querySelector("#download")!.addEventListener("click", download);
  void save();
}

function finalLog(): RunLog {
  const prev = log.steps[log.steps.length - 1];
  if (prev && prev.endT === undefined) prev.endT = now();
  recorder.stop();
  return {
    ...log,
    recorder: {
      motion: recorder.motion,
      orientation: recorder.orientation,
      pointer: recorder.pointer,
      touch: recorder.touch,
      page: recorder.page,
      genericSensors: recorder.genericSensors,
    },
  };
}

let finished: RunLog | null = null;

async function save() {
  finished = finalLog();
  const status = app.querySelector<HTMLElement>("#save-status")!;
  try {
    const res = await fetch("/api/log", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(finished) });
    const body = (await res.json()) as { saved?: string; error?: string };
    if (!res.ok || !body.saved) throw new Error(body.error ?? `HTTP ${res.status}`);
    status.textContent = `Saved to your PC: ${body.saved}`;
  } catch (err) {
    status.textContent = `Couldn't save to PC (${String(err)}). Use Download log.`;
  }
}

function download() {
  if (!finished) return;
  const blob = new Blob([JSON.stringify(finished)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `human-pulse-${finished.startedAt.replace(/[:.]/g, "-")}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

renderIntro();
