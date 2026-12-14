# TODOs

## 1. Server memory and disk growth under load

The verifier server keeps every challenge in memory and never removes expired ones, so memory grows without limit. At about 10,000 checks a day that's roughly 20–40 MB a day. Because anyone can request challenges without attestation, a simple request loop could exhaust memory much faster. Each run log in `logs/` also stores the full sensor data (0.4–1.1 MB per run), which would be about 4–7 GB of disk a day at that volume.

Possible fix, no database needed: periodically remove expired challenges, cap active challenges and rate-limit challenge requests per IP; keep full sensor data only for rejected or sampled runs, gzip logs, and delete them after N days. The planned in-memory per-attestation-chain rate limit (runs per intermediate certificate per 24 h) fits the same approach. It needs a shared store such as Redis only once the server runs on more than one instance.

## 2. Optional: pulse measurement via camera and flash (PPG)

An opt-in step, off by default, that operators can enable. It fits the HumanPulse name: a real pulse from the user, not just motion. The user covers the back camera with a fingertip while the flash is on. The app reduces each frame to one red/brightness value (about 30 fps for 15 s, roughly 450 numbers, 5–10 KB) and sends the raw series in the signed payload. The server filters it to the heart-rate band (0.7–3.5 Hz), finds the beats, and checks for a plausible rate, enough clear beats and natural beat-to-beat variation. It's the only signal from living tissue rather than motion, so it raises the cost for robot rigs, which would need a pulsing fake finger. It doesn't help against a leaked keybox (a generated wave passes) or paid humans.

Implementation notes: camera permission, CameraX with the torch on, auto-exposure and white balance locked once a finger covers the lens, and a "cover the camera and flash" prompt until it does. Start log-only like the other new checks, and tune on several phone models before giving it points. Costs: a privacy prompt, about 15 s of extra user time, and weaker signal with cold fingers or too much pressure.

## 3. Play Integrity API as an extra signal

Key attestation proves the key lives in genuine secure hardware with a locked bootloader, but it says nothing about how the app was installed or what else is running. Google's Play Integrity API adds that: the app requests an integrity token with a server nonce (for example, a hash of the challenge ID), and the server decrypts and checks the verdict through Google's API. Useful parts: `appIntegrity` (the app is the genuine build from Play), `deviceIntegrity` (`MEETS_DEVICE_INTEGRITY` / `MEETS_STRONG_INTEGRITY`), `accountDetails` (licensed via Play), and the optional app access risk and device recall signals.

Open points: it needs the app distributed through Google Play and a Google Cloud project, it has a daily request quota, and it adds a call to Google per run. Bind the token to the challenge so it can't be reused. Start log-only like the other new checks, then turn missing or failing verdicts into human-score penalties rather than rejections.

## 4. Per-phone run limits

Limit how many verifications one phone can do per day (for example, N per 24 h per `androidIdHash`, plus a cap per attestation key chain). This is the main lever against human farms and robot rigs, which reuse the same phones many times. Over the limit, either reject or lower the human score; to be decided.

Where the daily counts are stored is still to be decided: in server memory (lost on restart, single instance only), a small local file or SQLite database, or a shared store such as Redis once there is more than one server instance. Keep only the hash and counts, never the raw Android ID, and drop counts older than a few days.

## 5. Calm updates: deploy without losing open exams

Open exams live only in the api's memory. When we deploy a new version, the restart drops every open exam. A user who is in the middle of a task then gets "exam not found" and has to start again.

Calm updates avoid this. Start the new api first and send all new exams to it. Keep the old api running for 3 minutes (the exam lifetime) so its open exams can finish, then stop it. Caddy can route this: new exams go to the new api, and answers go to the api that created the exam (for example by a version prefix in `examId`). The result-token signing key must be the same on both, so tokens from either api verify.

Open points: Compose has no built-in rolling update, so this needs a small deploy script or a second api service. Once exams live in a shared store such as Redis, any api can finish any exam and this step is no longer needed.

## 6. "Why did I fail?" explanation

When a run fails or scores under the pass mark, the app shows a "Why?" button. It lists the main reasons in plain words, for example "the tilt was too small" or "the phone was not placed face down", so a real user knows what to do better on the next attempt.

Keep the user-facing reasons coarse. A precise answer ("tilt peak 21.4° < 22°") teaches a bot exactly what to fix. Detailed reasons go only to the server log and, later, to the customer's dashboard. The phone gets a short list of reason codes, and the library turns them into text.

## 7. Pass mark per device type and per customer

One default pass mark for everyone, plus optional pass marks per device type (for example, a lower mark for phones with weaker sensors or no StrongBox). Customers who use the library can set their own pass mark and other options on top of the default.

Open points: where customer settings live (hosted: per site key; self-hosted: config file), and how the pass mark interacts with the customer backend's own check of the token (the token always carries the raw value, so the backend can still apply a stricter rule).

## 8. Rename "score" to "pulse"

Call the result value the "human pulse" instead of the "human score": the token says `"pulse": 80`, and the app shows "Human pulse 80". It fits the product name. Do the rename before the first token format ships (step 7), so no customer depends on the old name.
