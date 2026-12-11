export type Vec3 = { x: number | null; y: number | null; z: number | null };

export interface MotionSample {
  t: number;
  eventTs: number;
  interval: number;
  acc: Vec3 | null;
  accG: Vec3 | null;
  rot: { alpha: number | null; beta: number | null; gamma: number | null } | null;
}

export interface OrientationSample {
  t: number;
  eventTs: number;
  alpha: number | null;
  beta: number | null;
  gamma: number | null;
  absolute: boolean;
}

export interface SensorSample {
  t: number;
  sensorTs: number | null;
  x: number | null;
  y: number | null;
  z: number | null;
}

export interface PointerSample {
  type: string;
  t: number;
  eventTs: number;
  pointerId: number;
  pointerType: string;
  isPrimary: boolean;
  x: number;
  y: number;
  pressure: number;
  width: number;
  height: number;
  tiltX: number;
  tiltY: number;
  twist: number;
  onTarget: boolean;
  isTrusted: boolean;
  activation: Activation | null;
  coalesced?: { t: number; x: number; y: number; pressure: number }[];
}

export interface TouchSample {
  type: string;
  t: number;
  eventTs: number;
  isTrusted: boolean;
  touches: {
    id: number;
    x: number;
    y: number;
    force: number;
    radiusX: number;
    radiusY: number;
    rotationAngle: number;
  }[];
}

export interface PageEvent {
  type: string;
  t: number;
  detail?: unknown;
}

export type Activation = { isActive: boolean; hasBeenActive: boolean };

export const activation = (): Activation | null => {
  const ua = (navigator as Navigator & { userActivation?: Activation }).userActivation;
  return ua ? { isActive: ua.isActive, hasBeenActive: ua.hasBeenActive } : null;
};

const now = () => performance.now();

const round = (v: number | null | undefined, digits = 5): number | null =>
  v == null || Number.isNaN(v) ? null : Number(v.toFixed(digits));

const vec = (v: DeviceMotionEventAcceleration | null): Vec3 | null =>
  v ? { x: round(v.x), y: round(v.y), z: round(v.z) } : null;

type GenericSensor = EventTarget & {
  x?: number;
  y?: number;
  z?: number;
  timestamp?: number;
  start(): void;
  stop(): void;
};
type GenericSensorCtor = new (opts: { frequency: number; referenceFrame?: string }) => GenericSensor;

export class Recorder {
  readonly motion: MotionSample[] = [];
  readonly orientation: OrientationSample[] = [];
  readonly pointer: PointerSample[] = [];
  readonly touch: TouchSample[] = [];
  readonly page: PageEvent[] = [];
  readonly genericSensors: Record<string, { requestedHz: number; error?: string; samples: SensorSample[] }> = {};
  private sensors: GenericSensor[] = [];
  private listeners: [EventTarget, string, EventListener][] = [];
  isTarget: (el: EventTarget | null) => boolean = () => false;
  onOrientation: ((s: OrientationSample) => void) | null = null;
  onMotion: ((s: MotionSample) => void) | null = null;

  start(): void {
    this.on(window, "devicemotion", (e) => {
      const m = e as DeviceMotionEvent;
      const s: MotionSample = {
        t: round(now(), 3)!,
        eventTs: round(m.timeStamp, 3)!,
        interval: m.interval,
        acc: vec(m.acceleration),
        accG: vec(m.accelerationIncludingGravity),
        rot: m.rotationRate
          ? { alpha: round(m.rotationRate.alpha), beta: round(m.rotationRate.beta), gamma: round(m.rotationRate.gamma) }
          : null,
      };
      this.motion.push(s);
      this.onMotion?.(s);
    });
    this.on(window, "deviceorientation", (e) => {
      const o = e as DeviceOrientationEvent;
      const s: OrientationSample = {
        t: round(now(), 3)!,
        eventTs: round(o.timeStamp, 3)!,
        alpha: round(o.alpha, 3),
        beta: round(o.beta, 3),
        gamma: round(o.gamma, 3),
        absolute: o.absolute,
      };
      this.orientation.push(s);
      this.onOrientation?.(s);
    });
    for (const type of ["pointerdown", "pointermove", "pointerup", "pointercancel"]) {
      this.on(document, type, (e) => this.recordPointer(e as PointerEvent));
    }
    for (const type of ["touchstart", "touchmove", "touchend", "touchcancel"]) {
      this.on(document, type, (e) => this.recordTouch(e as TouchEvent));
    }
    for (const type of ["visibilitychange", "blur", "focus", "resize", "orientationchange", "pagehide"]) {
      const target = type === "visibilitychange" ? document : window;
      this.on(target, type, () =>
        this.mark(type, { visibility: document.visibilityState, w: innerWidth, h: innerHeight }),
      );
    }
    this.on(window, "error", (e) => this.mark("error", { message: (e as ErrorEvent).message }));
    this.startGenericSensors();
  }

  stop(): void {
    for (const [target, type, fn] of this.listeners) target.removeEventListener(type, fn, true);
    this.listeners = [];
    for (const s of this.sensors) {
      try {
        s.stop();
      } catch {
        /* ignore */
      }
    }
    this.sensors = [];
  }

  mark(type: string, detail?: unknown): void {
    this.page.push({ type, t: round(now(), 3)!, detail });
  }

  private on(target: EventTarget, type: string, fn: EventListener): void {
    target.addEventListener(type, fn, { capture: true, passive: true });
    this.listeners.push([target, type, fn]);
  }

  private recordPointer(e: PointerEvent): void {
    const sample: PointerSample = {
      type: e.type,
      t: round(now(), 3)!,
      eventTs: round(e.timeStamp, 3)!,
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      isPrimary: e.isPrimary,
      x: round(e.clientX, 2)!,
      y: round(e.clientY, 2)!,
      pressure: round(e.pressure, 4)!,
      width: round(e.width, 2)!,
      height: round(e.height, 2)!,
      tiltX: e.tiltX,
      tiltY: e.tiltY,
      twist: e.twist,
      onTarget: this.isTarget(e.target),
      isTrusted: e.isTrusted,
      activation: e.type === "pointermove" ? null : activation(),
    };
    if (e.type === "pointermove" && typeof e.getCoalescedEvents === "function") {
      sample.coalesced = e.getCoalescedEvents().map((c) => ({
        t: round(c.timeStamp, 3)!,
        x: round(c.clientX, 2)!,
        y: round(c.clientY, 2)!,
        pressure: round(c.pressure, 4)!,
      }));
    }
    this.pointer.push(sample);
  }

  private recordTouch(e: TouchEvent): void {
    this.touch.push({
      type: e.type,
      t: round(now(), 3)!,
      eventTs: round(e.timeStamp, 3)!,
      isTrusted: e.isTrusted,
      touches: Array.from(e.changedTouches).map((tc) => ({
        id: tc.identifier,
        x: round(tc.clientX, 2)!,
        y: round(tc.clientY, 2)!,
        force: round(tc.force, 4)!,
        radiusX: round(tc.radiusX, 2)!,
        radiusY: round(tc.radiusY, 2)!,
        rotationAngle: round(tc.rotationAngle, 2)!,
      })),
    });
  }

  private startGenericSensors(): void {
    const w = window as unknown as Record<string, GenericSensorCtor | undefined>;
    const requestedHz = 60;
    for (const name of ["Accelerometer", "LinearAccelerationSensor", "Gyroscope", "GravitySensor"]) {
      const Ctor = w[name];
      if (!Ctor) {
        this.genericSensors[name] = { requestedHz, error: "not supported", samples: [] };
        continue;
      }
      const entry: { requestedHz: number; error?: string; samples: SensorSample[] } = { requestedHz, samples: [] };
      this.genericSensors[name] = entry;
      try {
        const sensor = new Ctor({ frequency: requestedHz });
        sensor.addEventListener("reading", () => {
          entry.samples.push({
            t: round(now(), 3)!,
            sensorTs: round(sensor.timestamp, 3),
            x: round(sensor.x),
            y: round(sensor.y),
            z: round(sensor.z),
          });
        });
        sensor.addEventListener("error", (ev) => {
          const err = (ev as unknown as { error?: { name?: string; message?: string } }).error;
          entry.error = `${err?.name ?? "error"}: ${err?.message ?? ""}`;
        });
        sensor.start();
        this.sensors.push(sensor);
      } catch (err) {
        entry.error = String(err);
      }
    }
  }
}

export function rateStats(times: number[]): { count: number; meanHz: number | null; medianIntervalMs: number | null; maxGapMs: number | null } {
  if (times.length < 2) return { count: times.length, meanHz: null, medianIntervalMs: null, maxGapMs: null };
  const gaps = times.slice(1).map((t, i) => t - times[i]).sort((a, b) => a - b);
  const span = times[times.length - 1] - times[0];
  return {
    count: times.length,
    meanHz: round(((times.length - 1) / span) * 1000, 2),
    medianIntervalMs: round(gaps[Math.floor(gaps.length / 2)], 3),
    maxGapMs: round(gaps[gaps.length - 1], 3),
  };
}
