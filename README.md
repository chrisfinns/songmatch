# SongMatch

Sing-back practice for real songs. Load a song, split off the vocal, pick a phrase,
hear it, sing it back, get graded on the melody. Runs entirely in the browser.

**Current stage: library + melody.** Add an MP3: it is split into vocal and
instrumental, the melody is pulled from the vocal, and all of it is stored in the
browser so a song is only split once. The song view plays full mix / vocal /
instrumental over a waveform and a piano roll of the sung notes. The Storage panel
shows what's kept (songs, the splitter model, the site's total) and clears songs or the
splitter.

`split-test.html` is the original split speed test (not linked from the app).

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

## Songs from YouTube (personal use)

**Off unless you turn it on**, so the site doesn't offer it to anyone else. Open the
site once with `?youtube=on` to turn it on in that browser (it's remembered), or
`?youtube=off` to turn it off again. To leave it out of the app entirely, build with
`SONGMATCH_YOUTUBE=off` (e.g. as an environment variable on a public Vercel project).

Once on, paste a YouTube link under **Add a song** and press **Get MP3** (or Enter). The
[SOS YouTube](https://www.sosyoutube.com) download page for the video opens in a new
tab. Download **MP3 – 320kbps** there, then drag the file anywhere onto SongMatch. An
MP3, or a `.songmatch` file, can be dropped onto the page any time. Video tags like
"(Official Video)" are dropped from the song's title. `src/youtube.ts`.

SongMatch can't download from YouTube itself: the browser won't let a page read
another site, and YouTube blocks scripts and cloud servers. Downloading is against
YouTube's terms. Keep it to songs you practise with.

## Phones: split on a computer, practise anywhere

Splitting doesn't fit in a phone browser. Measured in Chromium, starting the model
peaks around 1.2–1.3 GB and splitting around 3 GB; iOS Safari kills the tab well
before that, and the page just reloads. So:

- **Export** a song with ⤓ in the library: one `.songmatch` file with both stems,
  the melody, the beat grid and your practice progress (about 9 MB for 3 minutes).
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
(the stems as MP3, about 9 MB per 3-minute song). The model sits in Cache Storage.

Stems are encoded with LAME at V2 (about 190 kb/s) in a worker
([wasm-media-encoders](https://github.com/arseneyr/wasm-media-encoders), MIT; LAME is
LGPL) and decoded by the browser when a song opens. Decoded MP3 starts late, by a
delay that depends on the browser (1105 samples in Chromium), so each stem keeps a
short slice of its original audio and the decoded stem is lined up with it again:
the melody and beat grid were found on the original. `src/codec/`.

Every stem is checked before its 16-bit audio is let go: it's decoded again and
compared with the original near the start, middle and end of the song. If the vocal
or the instrumental is off by even one sample anywhere (out of step with the melody,
with the other stem, or drifting), the song keeps its 16-bit audio. The results go to
the browser console ("MP3 check …").

Songs added before this were kept as 16-bit audio (about 60 MB each). The app
compresses them in the background when it starts, one at a time, and says in the
Storage panel how much it saved. Older `.songmatch` exports still import, and are
compressed as they come in. Chromium frees the space at once; don't clear the site's
data in the browser to get it back: that deletes the songs.

## Measured

| Machine | Backend | Speed |
|---|---|---|
| Cloud container, 4 cores, headless Chromium | WASM, 4 threads | 2.2× song length (30 s took 65 s) |
| Mac mini, Chrome | WebGPU | 0.77× song length (30 s took 23 s; ~2.4 min for a 3-min song) |

## Practice

The screen keeps text to a glance: the practice settings (pre-roll, count-in, guide,
grading, take playback) fold away behind ⚙ in the practice card, the score shows once,
beside the region's name in a card that stays in view (the roll takes the height that's left),
and keyboard shortcuts are in the **?** tooltip at the end of the bar above the roll.

- **Regions** (`phrases` in the code) are found from the rests in the vocal and snapped to the beat. Drag either end of the selected one on the roll to move it (snaps to beats; hold Alt for no snap; on a touch screen, hold the end first), nudge in/out by a beat, or re-detect them. Below, a "phrase" is a region.
- **The melody line** is drawn as a "worm": thick and bright where it's sung strongly, thin and faded at weak spots like phrase tails. Note estimates sit faintly underneath (toggle **Notes**); they're for reference only.
- **Notes: hear and fix them.** Click or tap a note to hear it on a grand piano and pick it; it rings for at least 3 s (longer notes hold longer, up to 6 s). Drag it by the middle (open hand) to move it: up or down by semitones, sideways in time; each way only engages once you've clearly moved that way, so a pitch change doesn't nudge the timing. Drag an end (resize arrow, white handle; it can be grabbed a few px outside the note) to make it shorter or longer; where two notes meet, e.g. after a split, the meeting point slides. Notes stop at their neighbours. With a mouse any note drags, on a touch screen only the picked one (so swipes still scrub). Zoom in (+) for short notes; scroll up and down on the roll (on a phone, swipe up and down) to see higher or lower notes, and click or tap the note names to fit the rows to the notes again. Double-click a note to split it there. The bar that appears has ▼ ▲, **Split** (at the playhead if it's inside the note, else the middle), **Delete** and **Undo**; keys ↑ ↓, S, Delete, Esc, Ctrl/⌘+Z. While the bar is open, ← → pick and play the previous / next note instead of skipping 5 s, moving the song to it when it's off screen; Esc closes the bar and gives the skip back. Only the notes change: the pitch line, and so grading, stays as detected. Edits are saved, survive an analysis update, and changing **Pitch detection** asks before replacing them. Re-detect regions uses the edited notes. `src/melody/edit.ts`.
- **The piano** (`src/playback/piano.ts`) is the [Salamander Grand Piano V3](https://archive.org/details/SalamanderGrandPianoV3) by Alexander Holm (CC BY 3.0), one sample every minor third from A1 to A6, trimmed to 8 s (`web/piano/`, 2.6 MB; see its LICENSE.md). A song's range loads a second after it opens; other notes load when first clicked. The samples die fast, so a held note is lifted about 10 dB over its first second and goes through a small room reverb. If a sample can't load, a synthesised piano stands in.
- **Note sound** (by the Notes toggle; on a phone under ⚙ › Piano roll) switches to an **electric piano**: FM synthesis in the style of the classic tine sound (a 1:1 body whose bark settles, a 14:1 tine click, a faint chorus copy, a gentle autopan), through the same room. Nothing to download. The choice is remembered, and picking one plays the selected note.
- **Practice**: a pre-roll, then the phrase, then a count-in, then you sing it back. You're graded on the **pitch line**, not the notes: each moment of the line counts if you sang close enough to it, in any octave. **Grading** sets how close: Easy ±50¢ / ±0.25 s, Normal (default) ±35¢ / ±0.12 s, Strict ±25¢ / ±0.06 s, plus a small allowance for the whole take being early or late. Strong parts count more than faded tails. **Slides between notes aren't graded**: where the line climbs or falls faster than 15 semitones a second (about 66° on the roll at the default zoom; fitted over ±50 ms so vibrato doesn't count) it's a transition, and only the level parts are scored. Change it with **Skip slides over** in Grading (far right grades everything); a phrase that's nearly all slides is graded whole. Afterwards the line shows green where you matched it, red where you didn't, and stays blue where it wasn't graded; the live trace while you sing stays white over slides too.
- **Piano mode (P)** (`src/playback/notes.ts`): the notes of the piano roll play on the piano in place of the vocal, everywhere the vocal would (Play, Loop, the listen and guide parts of Practice, the original in ▶ Take), and a take is graded on **hitting the notes** instead of the pitch line. Each note is a whole semitone, graded over its whole length with the same tolerances, timing slack and octave freedom; every note counts the same, short or long, and the score is the mean. Afterwards each note turns green (hit), amber (close) or red (missed), and the result says how many you hit. The notes always show in Piano mode and are drawn solid, the one sounding lit up; the pitch line stays faintly for reference. The Vocal button and fader become Piano; the Note sound setting applies. Each note is held for its length and fades out as the next comes in, so nothing rings under it. Notes you edit while it plays are heard as edited. The mode is remembered; a phrase's progress is shared between the two modes.
- **Hide melody (H)**: target notes are hidden, but your own pitch line still shows, coloured **green** on pitch, **yellow** within a semitone, **red** off, **grey** where there's no note. It draws live while you sing.
- **Make your own region**: drag across the piano roll (snaps to beats; hold Alt for no snap). Regions can overlap; overlapping ones are stacked in the strip under the waveform. Delete removes the selected one.
- **Return point (↓, or ▼ Return above the roll)**: marks the playhead's spot, and stopping playback (or reaching the end) goes back there. Press it again there to clear it. Saved with the song. Not used while looping, which has its own start. While a note is picked, ↓ still lowers the note: Esc first.
- **Phone view** (`src/phone.ts`): phones get an app-style layout of the same controls. A songs screen, then a full-screen song screen that never scrolls or zooms: waveform, phrase strip, piano roll with a Hide melody toggle, phrase bar, and Play / Loop / Practice / Take at the bottom. Everything else is under ⚙. `?view=full` or `?view=phone` switches and is remembered.
- **On a phone**: swipe sideways on the piano roll to move through the song (flick to coast), swipe up/down to scroll the page, press and hold then drag to make a phrase (drag to the left or right edge and the roll scrolls, for a phrase longer than the screen), pinch to zoom. Drag along the waveform to scrub. A sideways swipe never makes a phrase.
- **Loop (O)**: loop the selected phrase with its pre-roll, just listening.
- **▶ Take (L)**: your take alone, or against the original vocal panned left/right or centred, with or without the instrumental; optionally after every take.
- Region strip: grey = not tried, red = needs practice, green = 3 passes (80%+) in a row.
- Tempo: detected from the instrumental; ½× / 2× fix half or double time, **T** taps the beat to line up bar lines.

## Speed

- **Speed** (by the mix buttons, or **,** slower / **.** faster): 100% down to 50%, same pitch. Playback and practice both use it; the count-in clicks at the slowed tempo, and a take sung slow is graded against the song's own timing.
- At 100% the stems play untouched. Slower, both stems go through one [Signalsmith Stretch](https://www.npmjs.com/package/signalsmith-stretch) node (MIT, WASM in an AudioWorklet), so they stay locked together. It loads the first time you pick a slower speed.
- `scripts/stretch.mjs` copies it into `dist/` with one fix: its `schedule()` threw away a queued start as soon as a stop was queued after it.
