# TODOs

## 1. Server memory and disk growth under load

The verifier server keeps every challenge in memory and never removes expired ones, so memory grows without limit. At about 10,000 checks a day that's roughly 20–40 MB a day. Because anyone can request challenges without attestation, a simple request loop could exhaust memory much faster. Each run log in `logs/` also stores the full sensor data (0.4–1.1 MB per run), which would be about 4–7 GB of disk a day at that volume.

Possible fix, no database needed: periodically remove expired challenges, cap active challenges and rate-limit challenge requests per IP; keep full sensor data only for rejected or sampled runs, gzip logs, and delete them after N days. The planned in-memory per-attestation-chain rate limit (runs per intermediate certificate per 24 h) fits the same approach. It needs a shared store such as Redis only once the server runs on more than one instance.

## 2. Optional: pulse measurement via camera and flash (PPG)

An opt-in step, off by default, that operators can enable. It fits the HumanPulse name: a real pulse from the user, not just motion. The user covers the back camera with a fingertip while the flash is on. The app reduces each frame to one red/brightness value (about 30 fps for 15 s, roughly 450 numbers, 5–10 KB) and sends the raw series in the signed payload. The server filters it to the heart-rate band (0.7–3.5 Hz), finds the beats, and checks for a plausible rate, enough clear beats and natural beat-to-beat variation. It's the only signal from living tissue rather than motion, so it raises the cost for robot rigs, which would need a pulsing fake finger. It doesn't help against a leaked keybox (a generated wave passes) or paid humans.

Implementation notes: camera permission, CameraX with the torch on, auto-exposure and white balance locked once a finger covers the lens, and a "cover the camera and flash" prompt until it does. Start log-only like the other new checks, and tune on several phone models before giving it points. Costs: a privacy prompt, about 15 s of extra user time, and weaker signal with cold fingers or too much pressure.
