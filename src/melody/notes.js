// From pitchmatch (js/zigzag.js): median + segmentNotes, unchanged.

export const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const i = (s.length - 1) / 2;
  return (s[Math.floor(i)] + s[Math.ceil(i)]) / 2;
};

/**
 * Split a sung phrase into notes. frames: voiced only, [{ t, freq }].
 * A note ends at a gap in the voicing, or where the pitch trend leaves it by
 * more than `jump` semitones. The trend is a centred average over `smooth`
 * seconds, about one vibrato cycle, so vibrato cancels out while a step to
 * the next note comes through whole. Glides and scoops leave only fragments
 * shorter than `minDur`, which are dropped; neighbours that end up at the
 * same pitch are merged. Returns [{ t0, t1, midi }] with midi fractional.
 */
export function segmentNotes(frames, { gap = 0.07, jump = 0.5, smooth = 0.15, minDur = 0.08, expect = 0 } = {}) {
  if (!frames.length) return [];
  // Sung fast, notes get shorter than the smoothing window and would blur
  // together. Knowing how many notes the phrase should hold, its length gives
  // the singer's own beat; scale the window to it. (Sung slowly, this changes
  // nothing, so wide vibrato still averages out.)
  if (expect > 1 && frames.length > 1) {
    const beat = (frames[frames.length - 1].t - frames[0].t) / expect;
    smooth = Math.min(smooth, 0.45 * beat);
    minDur = Math.min(minDur, 0.3 * beat);
  }
  const raw = frames.map((f) => 69 + 12 * Math.log2(f.freq / 440));
  const m = raw.map((_, i) => median(raw.slice(Math.max(0, i - 2), i + 3))); // drop 1–2 frame glitches

  // Voiced runs, split at gaps.
  const runs = [];
  let start = 0;
  for (let i = 1; i <= frames.length; i++) {
    if (i === frames.length || frames[i].t - frames[i - 1].t > gap) {
      runs.push([start, i]);
      start = i;
    }
  }

  const segs = [];
  for (const [a, b] of runs) {
    const trend = [];
    let lo = a;
    let hi = a;
    let sum = 0;
    for (let i = a; i < b; i++) {
      while (hi < b && frames[hi].t <= frames[i].t + smooth / 2) sum += m[hi++];
      while (frames[lo].t < frames[i].t - smooth / 2) sum -= m[lo++];
      trend.push(sum / (hi - lo));
    }
    let cur = [a];
    for (let i = a + 1; i < b; i++) {
      const level = median(cur.slice(-25).map((k) => m[k]));
      if (Math.abs(trend[i - a] - level) > jump) {
        segs.push(cur);
        cur = [i];
      } else cur.push(i);
    }
    segs.push(cur);
  }

  const notes = segs
    .map((pts) => ({ t0: frames[pts[0]].t, t1: frames[pts[pts.length - 1]].t, pts }))
    .filter((n) => n.t1 - n.t0 >= minDur);
  const merged = [];
  for (const n of notes) {
    const prev = merged[merged.length - 1];
    const level = (pts) => median(pts.map((k) => m[k]));
    if (prev && Math.abs(level(prev.pts) - level(n.pts)) < 0.5 && n.t0 - prev.t1 <= gap) {
      prev.pts = prev.pts.concat(n.pts);
      prev.t1 = n.t1;
    } else merged.push({ ...n });
  }
  return merged.map((n) => ({ t0: n.t0, t1: n.t1, midi: median(n.pts.map((k) => m[k])) }));
}
