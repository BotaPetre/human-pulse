# HumanPulse demo: USB tether test

A single browser page that runs one test and records everything:

1. **Tilt** the phone in a random direction. The arrow shows immediately; the
   tilt counts from the furthest point you reach in the opposite direction,
   so starting from an already-tilted position doesn't matter.
2. **Tap the strawberry** at a random spot on the screen.
3. **Put the phone flat on a table.** The app keeps recording and waits until
   the phone is flat and still for 0.7 s (brief noise under 0.1 s is
   ignored). After 10 s a "Skip" button appears if you can't put it down.
4. A **random vibration pattern** plays immediately (two pulses of 0.4–0.6 s
   with a 0.25–0.4 s gap) while the accelerometer records the phone's
   response on the table. The 0.7 s still period is the baseline.
5. A check mark draws and **"Verified"** appears. Nothing is scored yet; this
   run only collects data.

Each run saves a detailed JSON log to `demo/logs/` on your PC, sent over the
USB connection. Nothing leaves your machine, and nothing is hosted publicly.

## What you need

- An Android phone with Chrome.
- A USB cable.
- [Node.js](https://nodejs.org/) LTS (version 20 or later).
- [Android platform-tools](https://developer.android.com/tools/releases/platform-tools)
  (`adb`).

## One-time phone setup

1. Go to **Settings → About phone** and tap **Build number** 7 times to enable
   Developer options.
2. Go to **Settings → System → Developer options** and turn on **USB
   debugging**.
3. Plug the phone in, run `adb devices`, and accept the "Allow USB debugging"
   prompt on the phone. The phone should then be listed as `device`.

## Run it

```sh
cd demo
npm install
npm run dev                       # serves http://localhost:5173 on your PC only
adb reverse tcp:5173 tcp:5173     # in a second terminal, with the phone plugged in
```

On the phone, open **Chrome** at `http://localhost:5173`.

`adb reverse` makes your PC's port 5173 appear as `localhost:5173` on the
phone. Chrome treats `localhost` as a secure context, so the motion sensors
and vibration work without HTTPS. The dev server listens on your PC's
`localhost` only, so other devices on your network can't reach it.

Start each run with the phone in your hand, put it on a table when asked, and
run the test about 10 times. Each run prints `[human-pulse] saved logs/<file>.json` in the terminal.
If saving fails, the phone shows an error; check the terminal running Vite.
The version (e.g. `v0.0.4`) shows on the start and result screens and is saved
in each log as `appVersion`.

To debug, open `chrome://inspect` in Chrome on your PC to see the phone's
console.

## What a log contains

- **Device:** user agent, phone model (from client hints), screen, CPU cores,
  memory, sensor and API support, and `navigator.webdriver`.
- **Steps:** timing of each step, the tilt direction, baseline and peak
  angle, the strawberry position, where you tapped and how many times you
  missed.
- **Vibration:** the random pattern, the exact time it started, whether the
  browser accepted it, and `navigator.userActivation` at that moment.
- **Raw streams:** every `devicemotion` and `deviceorientation` sample, every
  pointer and touch event (including `isTrusted`, pressure, contact size and
  touch force), Generic Sensor API readings where available, and page events
  such as blur and visibility changes.
- **Summary:** sample rates for every sensor stream.
- **Features:** computed per run, for analysis:
  - **Put-down:** whether the phone was put down or already lying flat
    (`placement`), its tilt at the tap, peak rotation speed, estimated
    downward speed, when it first went flat, the touch-down bump, when the hand
    let go, and the small wiggles before that.
  - **Tilt:** reaction time, peak speed, number of speed peaks, wobble
    (reversals), overshoot, drift on the other axis, twist, tilting the wrong
    way first, and how well the orientation agrees with the gyroscope.
  - **Buzz:** shaking during the still period, motor-on, motor-off and after
    the buzz, and how well it matches the vibration pattern.
  - **Tremor:** gyroscope shake and the share of 7–13 Hz hand tremor while
    holding still and after the buzz.

Logs contain no camera, microphone, location or contact data. They do contain
your phone model and browser details, so only share them with people you
trust.
