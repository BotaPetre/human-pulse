import "./style.css";
import { Recorder, activation, rateStats, type OrientationSample } from "./recorder";

type Direction = "left" | "right" | "forward" | "back";

const TILT_THRESHOLD_DEG = 20;
const TILT_HOLD_MS = 250;
const POST_BUZZ_RECORD_MS = 1200;
const NO_SENSOR_SKIP_MS = 3000;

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
  vibration?: Record<string, unknown>;
  result?: Record<string, unknown>;
  summary?: Record<string, unknown>;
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
      <p class="muted">Tilt, tap the strawberry, feel the buzz. Every run saves a detailed log to your PC.</p>
      <button id="start" class="primary">Start</button>
      <p class="muted small">Hold the phone in your hand, not on a table.</p>
    </section>`;
  app.querySelector("#start")!.addEventListener("click", (e) => void start(e as MouseEvent), { once: true });
}

async function start(e: MouseEvent) {
  recorder?.stop();
  recorder = new Recorder();
  log = {
    schema: "human-pulse-demo/1",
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
      <div class="step-label">Step 1 of 2</div>
      <div class="arrow">${arrow}</div>
      <h2>${text}</h2>
      <div class="meter"><div class="fill" id="fill"></div></div>
      <p class="muted small" id="tilt-status">Waiting for tilt sensor…</p>
      <button id="skip" class="ghost hidden">No tilt sensor found. Skip</button>
    </section>`;
  const fill = app.querySelector<HTMLElement>("#fill")!;
  const status = app.querySelector<HTMLElement>("#tilt-status")!;
  const skip = app.querySelector<HTMLButtonElement>("#skip")!;
  const startedAt = now();
  let baseline: { beta: number; gamma: number } | null = null;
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
      baseline,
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
    if (s.beta == null || s.gamma == null) return;
    if (!baseline) {
      baseline = { beta: s.beta, gamma: s.gamma };
      status.textContent = "Keep going…";
      return;
    }
    const dBeta = s.beta - baseline.beta;
    const dGamma = s.gamma - baseline.gamma;
    const progress = { left: -dGamma, right: dGamma, forward: -dBeta, back: dBeta }[direction];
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
  const pulses = randInt(3, 5);
  const pattern: number[] = [];
  for (let i = 0; i < pulses; i++) {
    pattern.push(randInt(60, 220));
    if (i < pulses - 1) pattern.push(randInt(60, 180));
  }
  return pattern;
}

function runTap() {
  step("tap");
  app.innerHTML = `
    <section class="screen">
      <div class="top">
        <div class="step-label">Step 2 of 2</div>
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
      log.tap!.extraTapsAfterBuzz = ((log.tap!.extraTapsAfterBuzz as number) ?? 0) + 1;
      return;
    }
    triggered = true;
    document.removeEventListener("pointerdown", onMiss);
    const rect = berry.getBoundingClientRect();
    const activationAtTap = activation();
    const pattern = randomPattern();
    const calledAt = now();
    const accepted = typeof navigator.vibrate === "function" ? navigator.vibrate(pattern) : null;
    log.tap = {
      positionPct: { x: Number(xPct.toFixed(2)), y: Number(yPct.toFixed(2)) },
      rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height },
      tapPoint: { x: e.clientX, y: e.clientY },
      offsetFromCenter: { x: Number((e.clientX - (rect.x + rect.width / 2)).toFixed(2)), y: Number((e.clientY - (rect.y + rect.height / 2)).toFixed(2)) },
      reactionMs: Number((calledAt - shownAt).toFixed(1)),
      misses,
      isTrusted: e.isTrusted,
      pointerType: e.pointerType,
      activation: activationAtTap,
    };
    log.vibration = { pattern, calledAt, accepted, activationAtCall: activationAtTap };
    void runBuzz(berry, pattern, calledAt);
  });
}

async function runBuzz(berry: HTMLElement, pattern: number[], calledAt: number) {
  step("buzz");
  berry.classList.add("pulse");
  const total = pattern.reduce((a, b) => a + b, 0);
  await sleep(total + POST_BUZZ_RECORD_MS);
  log.vibration!.recordUntil = now();
  log.vibration!.patternMs = total;
  log.summary = summarize(pattern, calledAt);
  showVerified();
}

function summarize(pattern: number[], calledAt: number) {
  const motion = recorder.motion;
  const sensors = Object.fromEntries(
    Object.entries(recorder.genericSensors).map(([k, v]) => [k, { error: v.error ?? null, ...rateStats(v.samples.map((s) => s.t)) }]),
  );
  const segments: { on: boolean; start: number; end: number }[] = [];
  let t = calledAt;
  pattern.forEach((ms, i) => {
    segments.push({ on: i % 2 === 0, start: t, end: t + ms });
    t += ms;
  });
  const after = { on: false, start: t, end: t + POST_BUZZ_RECORD_MS };
  const before = { on: false, start: calledAt - 1000, end: calledAt };
  const mag = (s: (typeof motion)[number]) => {
    const a = s.acc;
    if (a && a.x != null && a.y != null && a.z != null) return Math.hypot(a.x, a.y, a.z);
    return null;
  };
  const rms = (start: number, end: number) => {
    const vals = motion.filter((s) => s.t >= start && s.t < end).map(mag).filter((v): v is number => v != null);
    if (!vals.length) return { n: 0, rms: null as number | null };
    return { n: vals.length, rms: Number(Math.sqrt(vals.reduce((a, v) => a + v * v, 0) / vals.length).toFixed(4)) };
  };
  const span = (segs: typeof segments) => {
    let n = 0;
    let sq = 0;
    for (const s of segs) {
      const r = rms(s.start, s.end);
      if (r.rms != null) {
        n += r.n;
        sq += r.rms * r.rms * r.n;
      }
    }
    return n ? { n, rms: Number(Math.sqrt(sq / n).toFixed(4)) } : { n: 0, rms: null };
  };
  const on = span(segments.filter((s) => s.on));
  const off = span(segments.filter((s) => !s.on));
  const baseline = rms(before.start, before.end);
  const tail = rms(after.start, after.end);
  return {
    deviceMotion: rateStats(motion.map((s) => s.t)),
    reportedIntervalMs: motion[0]?.interval ?? null,
    deviceOrientation: rateStats(recorder.orientation.map((s) => s.t)),
    genericSensors: sensors,
    linearAccRms: { before: baseline, vibrationOn: on, vibrationOffGaps: off, after: tail },
    onToBeforeRatio: on.rms != null && baseline.rms ? Number((on.rms / baseline.rms).toFixed(2)) : null,
    segments,
  };
}

function showVerified() {
  step("verified");
  log.result = { outcome: "verified", note: "Demo only: data is recorded, nothing is scored yet." };
  const s = log.summary as ReturnType<typeof summarize>;
  const hz = s.deviceMotion.meanHz != null ? `${s.deviceMotion.meanHz} Hz` : "no data";
  const ratio = s.onToBeforeRatio != null ? `${s.onToBeforeRatio}×` : "n/a";
  app.innerHTML = `
    <section class="screen center">
      <svg class="check" viewBox="0 0 52 52" aria-hidden="true">
        <circle class="check-circle" cx="26" cy="26" r="24" />
        <path class="check-mark" d="M14 27 L22.5 35.5 L39 17" />
      </svg>
      <h1 class="verified">Verified</h1>
      <p class="muted small">Demo only: nothing is scored yet.</p>
      <dl class="stats">
        <dt>Motion sample rate</dt><dd>${hz}</dd>
        <dt>Buzz vs still</dt><dd>${ratio}</dd>
      </dl>
      <p class="muted small" id="save-status">Saving log to your PC…</p>
      <div class="row">
        <button id="again" class="primary">Run again</button>
        <button id="download" class="ghost">Download log</button>
      </div>
    </section>`;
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
