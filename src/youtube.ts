// Songs from YouTube. SongMatch can't fetch from YouTube itself: the browser
// won't let a page read another site, and YouTube blocks scripts and cloud
// servers. So a pasted link opens a converter's download page in a new tab;
// you download the MP3 there and drag it onto SongMatch.

const ID = /^[A-Za-z0-9_-]{11}$/;

/** The video id in a YouTube link (watch, youtu.be, shorts, embed, live,
 *  music.youtube.com, or a converter link built from one), or null. */
export function youtubeId(text: string): string | null {
  const s = text.trim();
  let u: URL;
  try {
    u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
  let id: string | null = null;
  if (host === 'youtu.be') id = u.pathname.split('/')[1] ?? null;
  else if (/^(sos)?youtube(-nocookie)?\.com$/.test(host)) {
    id = u.searchParams.get('v') ?? u.pathname.match(/^\/(?:shorts|embed|live|v)\/([^/?#]+)/)?.[1] ?? null;
  }
  return id && ID.test(id) ? id : null;
}

/** The converter page that offers the video's audio as an MP3. */
export const downloadPage = (id: string) => `https://www.sosyoutube.com/watch?v=${id}`;

// Video tags in brackets, e.g. "[Official Video from the Five Feet Apart Film]".
const TAG = /\s*[[(【]([^\])】]*?)[\])】]/g;
const NOISE = /\b(official|video|audio|lyrics?|visuali[sz]er|mv|m\/v|hd|hq|4k|\d+\s?kbps)\b/i;

/** A song title from a downloaded file's name: the extension, a converter's
 *  "site.com - " prefix, a bitrate tag and video tags like "(Official Video)"
 *  go; "(feat. …)", "(Live …)" and the like stay. */
export function songTitle(fileName: string): string {
  const base = fileName.replace(/\.[^.]+$/, '');
  const t = base
    .replace(/^[\w-]+(\.[\w-]+)*\.(com|net|org|io|cc|to|app|me|tv)\s*[-_–]\s*/i, '')
    .replace(TAG, (tag, inner) => (NOISE.test(inner) ? '' : tag))
    .replace(/[\s_-]*\d+\s?kbps$/i, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return t || base;
}
