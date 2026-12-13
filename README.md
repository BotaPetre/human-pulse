# HumanPulse™

HumanPulse is an open-source library that estimates the likelihood that a
human is present, using device sensors and actions performed on the device
(for example tilt, touch and vibration response). It returns a score and a
short-lived result that a website or app verifies on its own backend.

HumanPulse provides evidence, not proof. It raises the cost of automated
interaction by scripts, headless browsers, virtual machines and AI agents. It
cannot prove that a human is present, and it cannot prove that two accounts
belong to different people.

**Status:** early research. Not ready for production use.

## API server

[`api/`](api/) is the HumanPulse server (Node 26 + TypeScript + Fastify). Work in
progress: so far it only answers `GET /ping`.

Run it locally (port 8787):

```bash
cd api
npm install
npm run dev
```

Run it with HTTPS in Docker (Caddy in front of the API):

```bash
cd deploy
HP_DOMAIN=localhost docker compose up --build
curl -k https://localhost/ping
```

Settings (env): `HP_PORT` (default 8787), `HP_HOST` (default `0.0.0.0`),
`HP_BODY_LIMIT_BYTES` (default 2 MiB), `HP_ANDROID_DEVICE_PROOF_URL` (default
`http://127.0.0.1:8788`), `HP_ANDROID_DEVICE_PROOF_TIMEOUT_MS` (default 2000), and
`HP_DOMAIN` for Caddy.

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
