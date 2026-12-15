# SongMatch

Sing-back practice for real songs. Load a song, split off the vocal, pick a phrase,
hear it, sing it back, get graded on the melody. Runs entirely in the browser.

**Current stage: library + melody.** Add an MP3: it is split into vocal and
instrumental, the melody is pulled from the vocal, and all of it is stored in the
browser so a song is only split once. The song view plays full mix / vocal /
instrumental over a waveform and a piano roll of the sung notes. The Storage panel
deletes single songs, clears all songs, or clears the cached model.

`split-test.html` is the original split speed test.

## Run locally

```bash
npm install
npm run dev           # http://localhost:5173
```

Add an MP3 with **Choose MP3…**. `?short=30` in the URL splits only the first 30 s,
for quick testing. `npm test` runs the melody tests.

`npm run dev` serves with `Cross-Origin-Opener-Policy` / `Cross-Origin-Embedder-Policy`,
which multi-threaded WASM needs. `vercel.json` sets the same headers in production.

## How the split works

- Model: Hybrid Transformer Demucs v4 (Meta), ONNX port from
  [demucs-js](https://github.com/bakkot/demucs-js), vendored in `src/split/` (MIT).
  The weights are **personal / research use only**.
- Runs in a Web Worker on onnxruntime-web: WebGPU when the browser has a GPU adapter,
  otherwise multi-threaded WASM on the CPU.
- The model is cached in the browser (Cache Storage) after the first download.
- The weights (174 MB) live in this repo as two ~87 MB parts in `model/`, because GitHub
  refuses files over 100 MB. The worker fetches both, joins them and checks the SHA-256
  from `model/manifest.json`. To re-split after changing the model:
  `split -n 2 -d -a 1 htdemucs.onnx model/htdemucs.onnx.part` and update the manifest.

## Phones: split on a computer, practise anywhere

Splitting doesn't fit in a phone browser. Measured in Chromium, starting the model
peaks around 1.2–1.3 GB and splitting around 3 GB; iOS Safari kills the tab well
before that, and the page just reloads. So:

- **Export** a song with ⤓ in the library: one `.songmatch` file with both stems,
  the melody, the beat grid and your practice progress (about 15 MB for 3 minutes).
- **Import song…** on the other device (AirDrop it to Files, or use iCloud Drive).
  Importing a song that's already there asks before replacing it. A `.songmatch`
  picked with **Choose MP3…** is imported too.
- On iPhone and iPad, **Choose MP3…** warns before splitting. If a split ever
  reloads the page, the next load says so instead of starting over silently.
- The file format is in `src/transfer.ts`.

## How the melody is found

`src/melody/`: the vocal is low-passed and decimated to 14.7 kHz, YIN (from pitchmatch)
gives a pitch every 10 ms, frames are gated by clarity and loudness relative to the
singing, and pitchmatch's `segmentNotes` turns that into notes. A last pass moves each
note boundary to where the pitch actually changes. A 3-minute vocal takes a few seconds.

## Storage

IndexedDB `songmatch`: `songs` (title, length, pitch track, notes) and `audio`
(the stems as 320 kbps MP3, about 15 MB per 3-minute song). The model sits in Cache Storage.

- The melody and tempo are found from the split's full-precision output, before it's
  encoded. The MP3s are for playback (and for re-analysing if you change Pitch detection:
  measured against the original, the notes come out the same).
- Encoding is LAME in WASM (`wasm-media-encoders`, in the split worker, ~60× real time).
  Decoding is the browser's own `decodeAudioData`.
- MP3 decoders pad the start differently (Chromium adds 1105 samples). Each stem stores
  a 4096-sample snippet of itself and where it was; after decoding it's found again and
  the stem is shifted back, so the stems stay sample-aligned with the melody everywhere.
  See `src/stems.ts`.
- Songs stored before this (16-bit PCM, about 4× the size) are converted in the
  background when the app opens; the Storage panel shows it while it runs.

## Measured

| Machine | Backend | Speed |
|---|---|---|
| Cloud container, 4 cores, headless Chromium | WASM, 4 threads | 2.2× song length (30 s took 65 s) |
| Mac mini, Chrome | WebGPU | 0.77× song length (30 s took 23 s; ~2.4 min for a 3-min song) |

## Practice

- **Phrases** are found from the rests in the vocal and snapped to the beat. Nudge in/out by a beat, or re-detect them.
- **The melody line** is drawn as a "worm": thick and bright where it's sung strongly, thin and faded at weak spots like phrase tails. Note estimates sit faintly underneath (toggle **Notes**); they're for reference only.
- **Practice**: a pre-roll, then the phrase, then a count-in, then you sing it back. You're graded on the **pitch line**, not the notes: each moment of the line counts if you sang close enough to it, in any octave. **Grading** sets how close: Easy ±50¢ / ±0.25 s, Normal (default) ±35¢ / ±0.12 s, Strict ±25¢ / ±0.06 s, plus a small allowance for the whole take being early or late. Strong parts count more than faded tails. Afterwards the line shows green where you matched it and red where you didn't.
- **Hide melody (H)**: target notes are hidden, but your own pitch line still shows, coloured **green** on pitch, **yellow** within a semitone, **red** off, **grey** where there's no note. It draws live while you sing.
- **Make your own phrase**: drag across the piano roll (snaps to beats; hold Alt for no snap). Overlapped phrases are trimmed. Delete removes the selected one.
- **Phone view** (`src/phone.ts`): phones get an app-style layout of the same controls. A songs screen, then a full-screen song screen that never scrolls or zooms: waveform, phrase strip, piano roll with a Hide melody toggle, phrase bar, and Play / Loop / Practice / Take at the bottom. Everything else is under ⚙. `?view=full` or `?view=phone` switches and is remembered.
- **On a phone**: swipe sideways on the piano roll to move through the song (flick to coast), swipe up/down to scroll the page, press and hold then drag to make a phrase, pinch to zoom. Drag along the waveform to scrub. A sideways swipe never makes a phrase.
- **Loop (O)**: loop the selected phrase with its pre-roll, just listening.
- **Hear last take (L)**: your take alone, or against the original vocal panned left/right or centred, with or without the instrumental; optionally after every take.
- Phrase lane: grey = not tried, red = needs practice, green = 3 passes (80%+) in a row.
- Tempo: detected from the instrumental; ½× / 2× fix half or double time, **T** taps the beat to line up bar lines.

## Speed

- **Speed** (by the mix buttons, or **,** slower / **.** faster): 100% down to 50%, same pitch. Playback and practice both use it; the count-in clicks at the slowed tempo, and a take sung slow is graded against the song's own timing.
- At 100% the stems play untouched. Slower, both stems go through one [Signalsmith Stretch](https://www.npmjs.com/package/signalsmith-stretch) node (MIT, WASM in an AudioWorklet), so they stay locked together. It loads the first time you pick a slower speed.
- `scripts/stretch.mjs` copies it into `dist/` with one fix: its `schedule()` threw away a queued start as soon as a stop was queued after it.
