import type { MotionSample, OrientationSample } from "./recorder";

export type Direction = "left" | "right" | "forward" | "back";
type Mat3 = number[];

const DEG = Math.PI / 180;
const r = (v: number | null | undefined, digits = 2): number | null =>
  v == null || !Number.isFinite(v) ? null : Number(v.toFixed(digits));

/** Device-to-earth rotation matrix for W3C deviceorientation angles (Z-X'-Y'' order), row-major. */
export function orientationMatrix(alpha: number, beta: number, gamma: number): Mat3 {
  const [ca, sa] = [Math.cos(alpha * DEG), Math.sin(alpha * DEG)];
  const [cb, sb] = [Math.cos(beta * DEG), Math.sin(beta * DEG)];
  const [cg, sg] = [Math.cos(gamma * DEG), Math.sin(gamma * DEG)];
  return [
    ca * cg - sa * sb * sg, -sa * cb, ca * sg + sa * sb * cg,
    sa * cg + ca * sb * sg, ca * cb, sa * sg - ca * sb * cg,
    -cb * sg, sb, cb * cg,
  ];
}

/** Rotation from `from` to `to`, expressed in the device frame of `from`, as a rotation vector in degrees. */
export function relativeRotation(from: Mat3, to: Mat3): [number, number, number] {
  const m = (i: number, j: number) => from[0 * 3 + i] * to[0 * 3 + j] + from[1 * 3 + i] * to[1 * 3 + j] + from[2 * 3 + i] * to[2 * 3 + j];
  const trace = m(0, 0) + m(1, 1) + m(2, 2);
  const theta = Math.acos(Math.max(-1, Math.min(1, (trace - 1) / 2)));
  if (theta < 1e-6) return [0, 0, 0];
  const k = theta / DEG / (2 * Math.sin(theta));
  return [(m(2, 1) - m(1, 2)) * k, (m(0, 2) - m(2, 0)) * k, (m(1, 0) - m(0, 1)) * k];
}

export const sampleMatrix = (s: OrientationSample): Mat3 | null =>
  s.alpha == null || s.beta == null || s.gamma == null ? null : orientationMatrix(s.alpha, s.beta, s.gamma);

/** Tilt in the device frame: progress toward the asked direction, drift on the other tilt axis, and twist. */
export function tiltComponents(rotvec: [number, number, number], direction: Direction) {
  const [x, y, z] = rotvec;
  const main = { forward: -x, back: x, left: -y, right: y }[direction];
  const off = direction === "forward" || direction === "back" ? y : x;
  return { main, off, twist: z };
}

function correlation(a: number[], b: number[]): number | null {
  const n = Math.min(a.length, b.length);
  if (n < 5) return null;
  const ma = a.slice(0, n).reduce((s, v) => s + v, 0) / n;
  const mb = b.slice(0, n).reduce((s, v) => s + v, 0) / n;
  let sab = 0, saa = 0, sbb = 0;
  for (let i = 0; i < n; i++) {
    sab += (a[i] - ma) * (b[i] - mb);
    saa += (a[i] - ma) ** 2;
    sbb += (b[i] - mb) ** 2;
  }
  return saa && sbb ? sab / Math.sqrt(saa * sbb) : null;
}

function interp(t: number, ts: number[], vs: number[]): number {
  if (t <= ts[0]) return vs[0];
  for (let i = 1; i < ts.length; i++) {
    if (t <= ts[i]) return vs[i - 1] + ((vs[i] - vs[i - 1]) * (t - ts[i - 1])) / (ts[i] - ts[i - 1] || 1);
  }
  return vs[vs.length - 1];
}

const smooth3 = (v: number[]) => v.map((_, i) => (v[Math.max(0, i - 1)] + v[i] + v[Math.min(v.length - 1, i + 1)]) / 3);

export function tiltFeatures(opts: {
  orientation: OrientationSample[];
  motion: MotionSample[];
  baseline: Mat3;
  baselineT: number;
  reachT: number | null;
  direction: Direction;
  thresholdDeg: number;
}) {
  const { orientation, motion, baseline, baselineT, reachT, direction, thresholdDeg } = opts;
  const endT = (reachT ?? Infinity) + 800;
  const pts: { t: number; main: number; off: number; twist: number; mat: Mat3 }[] = [];
  for (const s of orientation) {
    if (s.t < baselineT || s.t > endT) continue;
    const mat = sampleMatrix(s);
    if (!mat) continue;
    pts.push({ t: s.t, mat, ...tiltComponents(relativeRotation(baseline, mat), direction) });
  }
  if (pts.length < 5) return { samples: pts.length, error: "not enough orientation samples" };
  const reach = reachT ?? pts[pts.length - 1].t;
  const pre = pts.filter((p) => p.t <= reach);
  const post = pts.filter((p) => p.t > reach);

  const onset = pts.find((p) => p.main > 2);
  const vel = pre.slice(1).map((p, i) => ({ t: p.t, v: ((p.main - pre[i].main) * 1000) / Math.max(1, p.t - pre[i].t) }));
  const vs = smooth3(vel.map((v) => v.v));
  const peakIdx = vs.reduce((best, v, i) => (v > vs[best] ? i : best), 0);
  const peakVel = vs[peakIdx] ?? null;
  const velPeaks = vs.filter((v, i) => i > 0 && i < vs.length - 1 && v > vs[i - 1] && v >= vs[i + 1] && v > 0.25 * (peakVel ?? 0)).length;

  const sm = smooth3(pre.map((p) => p.main));
  const steps = sm.slice(1).map((v, i) => v - sm[i]).filter((d) => Math.abs(d) > 0.05);
  let reversals = 0;
  for (let i = 1; i < steps.length; i++) if (Math.sign(steps[i]) !== Math.sign(steps[i - 1])) reversals++;

  const minMain = Math.min(...pre.map((p) => p.main));
  const atReach = pre[pre.length - 1];

  const angVel = pts.slice(1).map((p, i) => ({
    t: p.t,
    w: (Math.hypot(...relativeRotation(pts[i].mat, p.mat)) * 1000) / Math.max(1, p.t - pts[i].t),
  }));
  const gyro = motion.filter((m) => m.rot && m.t >= baselineT && m.t <= reach);
  const gyroAgreement =
    angVel.length > 5 && gyro.length > 5
      ? correlation(
          gyro.map((m) => Math.hypot(m.rot!.alpha ?? 0, m.rot!.beta ?? 0, m.rot!.gamma ?? 0)),
          gyro.map((m) => interp(m.t, angVel.map((a) => a.t), angVel.map((a) => a.w))),
        )
      : null;

  return {
    samples: pts.length,
    method: "relative rotation from deviceorientation matrix (device frame)",
    reachMs: r(reach - baselineT, 1),
    reactionMs: onset ? r(onset.t - baselineT, 1) : null,
    peakVelocityDegS: r(peakVel, 1),
    timeToPeakVelocityMs: onset && vel[peakIdx] ? r(vel[peakIdx].t - onset.t, 1) : null,
    velocityPeaks: velPeaks,
    reversals,
    maxDeg: r(Math.max(...pts.map((p) => p.main)), 1),
    overshootDeg: post.length ? r(Math.max(...post.map((p) => p.main)) - thresholdDeg, 1) : null,
    wrongWayFirstDeg: minMain < -3 ? r(-minMain, 1) : 0,
    offAxisMaxDeg: r(Math.max(...pre.map((p) => Math.abs(p.off))), 1),
    offAxisAtReachDeg: r(atReach.off, 1),
    twistMaxDeg: r(Math.max(...pre.map((p) => Math.abs(p.twist))), 1),
    gyroAgreement: r(gyroAgreement, 3),
  };
}

/** Per-sample change in acceleration (incl. gravity): a high-pass signal that removes the slow hand pose. */
function accelChange(motion: MotionSample[]): { t: number; e: number }[] {
  const out: { t: number; e: number }[] = [];
  for (let i = 1; i < motion.length; i++) {
    const a = motion[i].accG;
    const b = motion[i - 1].accG;
    if (!a || !b || a.x == null || a.y == null || a.z == null || b.x == null || b.y == null || b.z == null) continue;
    out.push({ t: motion[i].t, e: Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) });
  }
  return out;
}

const rmsOf = (v: number[]) => (v.length ? Math.sqrt(v.reduce((s, x) => s + x * x, 0) / v.length) : null);

export function buzzFeatures(motion: MotionSample[], pattern: number[], calledAt: number, stillStart: number, afterMs: number) {
  const e = accelChange(motion);
  const segs: { on: boolean; start: number; end: number }[] = [];
  let t = calledAt;
  pattern.forEach((ms, i) => {
    segs.push({ on: i % 2 === 0, start: t, end: t + ms });
    t += ms;
  });
  const end = t;
  const pick = (ranges: { start: number; end: number }[]) => e.filter((s) => ranges.some((rg) => s.t >= rg.start && s.t < rg.end)).map((s) => s.e);
  const still = pick([{ start: stillStart, end: calledAt }]);
  const on = pick(segs.filter((s) => s.on));
  const off = pick(segs.filter((s) => !s.on));
  const after = pick([{ start: end, end: end + afterMs }]);
  const [sR, onR, offR, aR] = [rmsOf(still), rmsOf(on), rmsOf(off), rmsOf(after)];

  const win = e.filter((s) => s.t >= calledAt - 300 && s.t < end + 600);
  let best = { r: -Infinity, lagMs: 0 };
  for (let lag = 0; lag <= 150; lag += 5) {
    const w = win.map((s) => (segs.some((g) => g.on && s.t >= g.start + lag && s.t < g.end + lag) ? 1 : 0));
    const c = correlation(w, win.map((s) => s.e));
    if (c != null && c > best.r) best = { r: c, lagMs: lag };
  }
  return {
    signal: "rms of per-sample change in accelerationIncludingGravity (m/s²)",
    samples: { still: still.length, on: on.length, off: off.length, after: after.length },
    rms: { still: r(sR, 4), on: r(onR, 4), off: r(offR, 4), after: r(aR, 4) },
    onToStill: sR && onR != null ? r(onR / sR) : null,
    onToOff: offR && onR != null ? r(onR / offR) : null,
    patternMatch: { r: r(best.r === -Infinity ? null : best.r, 3), lagMs: best.lagMs },
    segments: segs,
  };
}

function bandRatio(x: number[], hz: number, lo: number, hi: number, totalLo = 1, totalHi = 25): number | null {
  const n = x.length;
  if (n < 16) return null;
  const mean = x.reduce((s, v) => s + v, 0) / n;
  let band = 0, total = 0;
  for (let k = 1; k <= n / 2; k++) {
    const f = (k * hz) / n;
    if (f < totalLo || f > totalHi) continue;
    let re = 0, im = 0;
    for (let i = 0; i < n; i++) {
      const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
      const v = (x[i] - mean) * w;
      re += v * Math.cos((2 * Math.PI * k * i) / n);
      im -= v * Math.sin((2 * Math.PI * k * i) / n);
    }
    const p = re * re + im * im;
    total += p;
    if (f >= lo && f <= hi) band += p;
  }
  return total ? band / total : null;
}

export function tremorFeatures(motion: MotionSample[], start: number, end: number) {
  const m = motion.filter((s) => s.rot && s.t >= start && s.t < end);
  if (m.length < 16) return { samples: m.length, error: "window too short" };
  const ts = m.map((s) => s.t);
  const gaps = ts.slice(1).map((t, i) => t - ts[i]).sort((a, b) => a - b);
  const hz = 1000 / gaps[Math.floor(gaps.length / 2)];
  const axes = (["alpha", "beta", "gamma"] as const).map((k) => m.map((s) => s.rot![k] ?? 0));
  const centered = axes.map((a) => {
    const mu = a.reduce((s, v) => s + v, 0) / a.length;
    return a.map((v) => v - mu);
  });
  const mag = m.map((_, i) => Math.hypot(centered[0][i], centered[1][i], centered[2][i]));
  const lin = m.map((s) => (s.acc && s.acc.x != null && s.acc.y != null && s.acc.z != null ? Math.hypot(s.acc.x, s.acc.y, s.acc.z) : 0));
  return {
    samples: m.length,
    windowMs: r(end - start, 1),
    sampleHz: r(hz, 1),
    gyroRmsDegS: r(rmsOf(mag), 3),
    linearAccRms: r(rmsOf(lin), 4),
    band7to13HzShare: r(Math.max(...centered.map((a) => bandRatio(a, hz, 7, 13) ?? 0)), 3),
  };
}

/** Put-down movement between the strawberry tap and the moment the phone was detected resting flat. */
export function putDownFeatures(motion: MotionSample[], tapT: number, placedAt: number, holdMs: number) {
  const pts: { t: number; flatDeg: number; gyro: number; jerk: number; up: number }[] = [];
  let prev: MotionSample | null = null;
  for (const m of motion) {
    if (m.t < tapT - 50 || m.t > placedAt) continue;
    const g = m.accG;
    if (!g || g.x == null || g.y == null || g.z == null) continue;
    const n = Math.hypot(g.x, g.y, g.z);
    if (!n) continue;
    const p = prev?.accG;
    const a = m.acc;
    pts.push({
      t: m.t,
      flatDeg: Math.acos(Math.max(-1, Math.min(1, g.z / n))) / DEG,
      gyro: m.rot ? Math.hypot(m.rot.alpha ?? 0, m.rot.beta ?? 0, m.rot.gamma ?? 0) : 0,
      jerk: p && p.x != null && p.y != null && p.z != null ? Math.hypot(g.x - p.x, g.y - p.y, g.z - p.z) : 0,
      up: a && a.x != null && a.y != null && a.z != null ? (a.x * g.x + a.y * g.y + a.z * g.z) / n : 0,
    });
    prev = m;
  }
  if (pts.length < 5) return { samples: pts.length, placement: null, error: "not enough motion samples" };
  const rel = (t: number | null | undefined) => (t == null ? null : r(t - tapT, 1));
  const after = pts.filter((p) => p.t >= tapT);
  const heldTiltAtTapDeg = after[0].flatDeg;
  const firstFlat = after.find((p) => p.flatDeg <= 10) ?? null;
  const lowerEnd = firstFlat ? firstFlat.t + 300 : placedAt;
  const lowering = after.filter((p) => p.t <= lowerEnd);
  const peak = lowering.reduce((b, p) => (p.gyro > b.gyro ? p : b), lowering[0]);
  const placement = heldTiltAtTapDeg >= 20 || peak.gyro >= 30 ? "put-down" : "already-flat";

  const gs = smooth3(lowering.map((p) => p.gyro));
  const gyroBursts = gs.filter((v, i) => i > 0 && i < gs.length - 1 && v > gs[i - 1] && v >= gs[i + 1] && v > 0.25 * peak.gyro && v > 20).length;

  let v = 0;
  let minV = 0;
  for (let i = 1; i < lowering.length; i++) {
    v += (lowering[i].up * (lowering[i].t - lowering[i - 1].t)) / 1000;
    minV = Math.min(minV, v);
  }

  const quietFrom = placedAt - holdMs;
  const moving = after.filter((p) => p.t < quietFrom && (p.gyro > 3 || p.jerk > 0.3));
  const release = moving.length ? moving[moving.length - 1] : null;
  const contactWin = after.filter((p) => firstFlat && p.t >= firstFlat.t - 100 && p.t <= (release?.t ?? quietFrom));
  const touchdown = contactWin.length ? contactWin.reduce((b, p) => (p.jerk > b.jerk ? p : b), contactWin[0]) : null;
  let wiggles = 0;
  if (touchdown && release) {
    const w = after.filter((p) => p.t > touchdown.t && p.t <= release.t);
    for (let i = 1; i < w.length; i++) if (w[i].jerk > 0.3 && w[i - 1].jerk <= 0.3) wiggles++;
  }

  return {
    samples: pts.length,
    placement,
    heldTiltAtTapDeg: r(heldTiltAtTapDeg, 1),
    firstFlatMs: rel(firstFlat?.t),
    peakGyroDegS: r(peak.gyro, 1),
    peakGyroAtMs: rel(peak.t),
    gyroBursts,
    peakDownwardSpeedMS: r(-minV, 3),
    touchdownMs: rel(touchdown?.t),
    touchdownJerk: r(touchdown?.jerk, 2),
    releaseMs: rel(release?.t),
    wigglesBeforeRelease: wiggles,
    peakLinearAcc: r(Math.max(...after.map((p) => Math.abs(p.up))), 2),
    durationMs: r(placedAt - tapT, 1),
  };
}
