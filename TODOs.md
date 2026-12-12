# TODOs

## 1. Server memory and disk growth under load

The verifier server keeps every challenge in memory and never removes expired ones, so memory grows without limit. At about 10,000 checks a day that's roughly 20–40 MB a day. Because anyone can request challenges without attestation, a simple request loop could exhaust memory much faster. Each run log in `logs/` also stores the full sensor data (0.4–1.1 MB per run), which would be about 4–7 GB of disk a day at that volume.

Possible fix, no database needed: periodically remove expired challenges, cap active challenges and rate-limit challenge requests per IP; keep full sensor data only for rejected or sampled runs, gzip logs, and delete them after N days. The planned in-memory per-attestation-chain rate limit (runs per intermediate certificate per 24 h) fits the same approach. It needs a shared store such as Redis only once the server runs on more than one instance.
