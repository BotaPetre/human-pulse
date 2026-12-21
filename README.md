# HumanPulse™

HumanPulse is an open-source library that estimates the likelihood that a
human is present, using device sensors and actions performed on the device
(for example tilt, touch and vibration response). It returns a pulse and a
short-lived result that a website or app verifies on its own backend.

HumanPulse provides evidence, not proof. It raises the cost of automated
interaction by scripts, headless browsers, virtual machines and AI agents. It
cannot prove that a human is present, and it cannot prove that two accounts
belong to different people.

**Status:** early research. Not ready for production use.

## API server

[`api/`](api/) is the HumanPulse server (Node 26 + TypeScript + Fastify). Work in
progress: it answers `GET /ping`, `POST /v1/start-exam` and `POST /v1/verify-exam`.

Run it locally (port 8787):

```bash
cd api
npm install
npm run dev
```

Run it with HTTPS in Docker (Caddy in front of the API):

```bash
cd deploy
HP_DOMAIN=localhost HP_ANDROID_APP_SIGNING_CERT_SHA256=<64 hex> docker compose up --build
curl -k https://localhost/v1/start-exam -H 'content-type: application/json' \
  -d '{"customerRequestGUID":"3f2b8c1e-9a4d-4e7b-8f21-6c0d5a9e1b34","platform":"android","lib":"curl/1"}'
```

`/ping` is only for Docker's health check; Caddy answers it with 404 from outside.

Settings (env): `HP_PORT` (default 8787), `HP_HOST` (default `0.0.0.0`),
`HP_BODY_LIMIT_BYTES` (default 2 MiB), `HP_TRUST_PROXY_HOPS` (default 0; Compose sets 1
for Caddy), `HP_MAX_OPEN_EXAMS` (default 10000), `HP_EXAM_RATE_LIMIT_PER_MINUTE` (default 30
per IP), `HP_VERIFY_RATE_LIMIT_PER_MINUTE` (default 30 per IP), `HP_ANSWER_MAX_BYTES`
(default 2 MiB unpacked), `HP_ANDROID_APP_SIGNING_CERT_SHA256` (required, 64 hex
characters, colons allowed), `HP_ANDROID_DEVICE_PROOF_URL` (default
`http://127.0.0.1:8788`), `HP_ANDROID_DEVICE_PROOF_TIMEOUT_MS` (default 2000),
`HP_PULSE_CONFIG_FILE` (empty means the built-in `api/config/pulse.json`), and
`HP_DOMAIN` for Caddy.

Tests: `npm test`.

### `POST /v1/start-exam`

The app's first call. It sends the customer request GUID that the customer backend made for this action
(a random GUID, for example from `crypto.randomUUID()`), and gets back a device task and a human
task. The exam is kept in memory for 180 s.

- `deviceTask`: random bytes that the phone's secure chip signs into its proof, so the proof is
  from this exam and not replayed. Android, iOS and WebAuthn call this the attestation challenge.
- `humanTask`: random physical instructions for the user (tilt, place face down, buzz pattern).

```
POST /v1/start-exam   { "customerRequestGUID": "3f2b8c1e-...", "platform": "android" | "ios" | "web", "lib": "android/1.0.0" }
200 { "examGUID", "deviceTask": base64url 32 bytes, "expiresAt": ms, "maxAttempts": 3,
      "humanTask": { "tiltDirection", "tiltMinDeg", "tiltHoldMs",
                     "placementOrientation": "faceDown", "buzzPatternMs": [...], "maxRunMs": 30000 } }
400 bad body   429 too many from this IP (Retry-After)   503 too many open exams
```

### `POST /v1/verify-exam`

The app's second call. It sends the exam GUID, the Android chip proof and the answer text. The
answer stays a JSON string because the chip signs those exact bytes. The request body can be plain
JSON or gzip (`Content-Encoding: gzip`); the unpacked answer is capped by `HP_ANSWER_MAX_BYTES`.

```
POST /v1/verify-exam
{
  "examGUID": "3f2b8c1e-...",
  "proof": {
    "certificateChain": [base64 DER leaf first, 2-10 items],
    "signature": base64 DER ECDSA signature over the UTF-8 answer bytes
  },
  "answer": "{\"examGUID\":...,\"humanTask\":...,\"sensors\":...,\"events\":...}"
}

200 { "verdict": "pass" | "fail", "humanPulse": 0-100, "attempt": 1, "attemptsLeft": 2, "reasons": [] }
400 bad body or answer   404 unknown or expired exam   409 no attempt available
413 answer too large     429 too many from this IP      503 device proof unavailable
```

The answer contains `examGUID`, the unchanged `humanTask`, optional sensor lists under `sensors`,
and timestamped entries under `events`. Each sensor series uses parallel `timestampsMs`, `x`, `y`
and `z` lists. `timestampsMs` and each event's `timestampMs` use the same monotonic clock, in
milliseconds since answer recording started. Sensor values keep the sensor's own digits (32-bit
values, not widened to 64-bit). There is no version field: each later check reads its own fields,
and a field never changes meaning. Unknown fields are rejected.

`POST /v1/verify-exam` returns `humanPulse`, an integer from 0 to 100. A pass returns the
calculated value. Every fail returns `humanPulse: 0`, whatever the real value was, so a bot cannot
learn how close it came. The real value and a small numeric breakdown are only in the server log.

Before pulse calculation, impossible answer structures always fail with `answer-invalid` in every
mode. Examples are mismatched parallel sensor lengths, decreasing timestamps, negative timestamps,
a recording longer than `maxRunMs`, or a recording that could not fit between exam creation and
verification.

Pulse calculation starts at 0, and each passing check adds its configured points. Missing data
earns nothing and is not a public failure reason. The checks are:

- `tilt`: the requested tilt was reached, held, and started with human-like reaction time.
  Public reason on failure: `tilt-not-done`.
- `gyroAgreesWithTilt`: integrated gyroscope motion roughly agrees with rotation-vector motion.
  Public reason on failure: `motion-not-human`.
- `faceDown`: gravity shows a sustained move from non-flat to face down around the placement step.
  The user may start slightly before the placement prompt, but not before the tilt can finish.
  Public reason on failure: `not-placed-face-down`.
- `buzz`: accelerometer disturbance matches the randomized vibration pattern.
  Public reason on failure: `motion-not-human`.
- `tremor`: the held-hand period between the tilt and placement prompts contains small natural high-frequency motion.
  Public reason on failure: `motion-not-human`.
- `sampleTiming`: sensor intervals and jitter are plausible for real phone sensors.
  Public reason on failure: `motion-not-human`.

The answer events used by these checks are `tiltPromptShown`, `placePromptShown` and `buzzStarted`.
Unknown event names are allowed and ignored, so later signals can add events without changing old ones.

All pulse thresholds live in `api/config/pulse.json`. The file is validated at startup, unknown
fields are rejected, inverted ranges are rejected, and check weights must total exactly 100.
`mode` is `enforce` by default:
`passMark` decides the verdict. In `shadow` mode, the pulse is calculated, logged and returned on
pass, but does not decide the verdict. `passMark.byPlatform` falls back to `passMark.default` when
a platform is missing. Set `HP_PULSE_CONFIG_FILE` to use a private tuned file. In Compose, mount
that file into the api container and set the variable to its container path.

When we add a signal, old apps receive a lower pulse and must update. The api logs which checks ran
on each attempt. Every public path starts with `/v1/`. `/ping` stays internal.

## Device proof

[`device-proof/android/`](device-proof/android/) is a small internal service (Kotlin, Java 21)
that checks an Android phone's chip proof (key attestation) with Google's
library and reports what the chip vouched for. Only the API calls it. In Docker
Compose it starts with the rest.

Run it locally (port 8788, needs Java 21):

```bash
cd device-proof/android
./gradlew run
```

Settings (env): `HP_PORT` (default 8788), `HP_HOST` (default `127.0.0.1`;
the Docker image sets `0.0.0.0`).

## Demo

[`demo/`](demo/) has a browser test page for Android Chrome that you run
locally over a USB cable. It records tilt, touch and vibration data to your PC.

## License

The source code is licensed under the [Apache License 2.0](LICENSE). See
[NOTICE](NOTICE).

## Name

BotaPetre claims the names "HumanPulse" and "Human Pulse" (not registered).
The names are not covered by the code license. Forks and modified versions
must use a different name. See [NAME-POLICY.md](NAME-POLICY.md).
