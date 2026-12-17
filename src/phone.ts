// Phone view: an app-style layout for phones, built from the same controls as
// the full view (they keep their ids, so app.ts drives both the same way).
//
//   Songs screen: import, library, storage.
//   Song screen: fills the screen and never scrolls or zooms. Top bar, waveform,
//   phrase strip, piano roll, phrase bar, status, and Play / Loop / Practice /
//   Take within thumb reach. Everything else is in a settings sheet.
//
// On for touch screens whose short side is under 600 px (phones, not tablets).
// ?view=phone or ?view=full forces one and remembers it.

const VIEW_KEY = 'songmatch-view';

export function wantsPhone(): boolean {
  const asked = new URLSearchParams(location.search).get('view');
  if (asked === 'phone' || asked === 'full') localStorage.setItem(VIEW_KEY, asked);
  const saved = localStorage.getItem(VIEW_KEY);
  if (saved === 'phone') return true;
  if (saved === 'full') return false;
  return matchMedia('(pointer: coarse)').matches && Math.min(screen.width, screen.height) < 600;
}

export function setupPhone(back: () => void): boolean {
  const coarse = matchMedia('(pointer: coarse)').matches;
  if (!wantsPhone()) {
    // A phone in the full view gets a way back.
    if (coarse) {
      const a = document.querySelector('header a')!;
      const link = el('a', '', 'Phone view');
      (link as HTMLAnchorElement).href = '?view=phone';
      a.before(link);
      (a as HTMLElement).style.marginLeft = '14px';
      link.style.marginLeft = 'auto';
    }
    return false;
  }
  const $ = (id: string) => document.getElementById(id)!;
  document.documentElement.classList.add('phone');

  // No page zoom: not by pinching, double-tapping or touching a form control.
  document.querySelector('meta[name=viewport]')!.setAttribute('content',
    'width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover');
  for (const t of ['gesturestart', 'gesturechange', 'gestureend']) document.addEventListener(t, (e) => e.preventDefault());
  document.addEventListener('touchmove', (e) => { if (e.touches.length > 1) e.preventDefault(); }, { passive: false });

  // Songs screen: importing is what a phone does (it can't split), so it leads.
  $('importBtn').classList.add('primary');
  $('addBtn').classList.remove('primary');
  // Library first; storage folded away.
  const [addCard, libCard, storeCard] = document.querySelectorAll<HTMLElement>('aside > .card');
  addCard.before(libCard);
  const fold = el('details', 'card store');
  const sum = el('summary', '', 'Storage');
  storeCard.querySelector('h2')!.remove();
  fold.append(sum, ...storeCard.childNodes);
  storeCard.replaceWith(fold);

  // Song screen. Look every control up while it's still in the page.
  const song = $('song');
  const [title, time, roll, prev, next, phraseName, phraseInfo, status, meter, result, play, loop, practice, hear, mode, grading] =
    ['title', 'time', 'roll', 'prevPhrase', 'nextPhrase', 'phraseName', 'phraseInfo', 'pstatus', 'meterWrap', 'presult',
      'play', 'loopBtn', 'practiceBtn', 'hearBtn', 'mode', 'gradingPanel'].map($);
  const overview = $('overview'), lane = $('lane');
  const gear = el('button', 'gear', '⚙');
  gear.title = 'Settings';
  const backBtn = el('button', 'back', '‹ Songs');
  backBtn.onclick = back;
  const ttl = el('div', 'ttl');
  ttl.append(title, time);
  const top = el('div', 'ptop');
  top.append(backBtn, ttl, gear);

  // Piano mode and Hide melody float on the roll as toggles.
  const hide = $('hideMelody').closest('label')!;
  hide.classList.add('chip');
  const piano = $('pianoMode').closest('label')!;
  piano.classList.replace('toggle', 'chip');
  piano.querySelector('span')!.textContent = 'Piano';
  const chips = el('div', 'chips');
  chips.append(piano, hide);
  const rollWrap = roll.parentElement!; // .rollwrap, which also holds the note bar
  rollWrap.append(chips);
  const name = el('div', 'pname');
  name.append(phraseName, phraseInfo);
  const phraseBar = el('div', 'pphrase');
  phraseBar.append(prev, name, next);

  const stat = el('div', 'pstat');
  stat.append(status, meter, result);
  status.textContent = 'Pick a phrase, or hold and drag on the roll to make one.';

  hear.textContent = '▶ Take';
  hear.title = 'Play your last take back';
  play.classList.remove('primary'); // Practice is the one main action
  const actions = el('div', 'pbar');
  actions.append(play, loop, practice, hear);

  const [phraseRow, hearRow] = song.querySelectorAll<HTMLElement>('.prow.small');
  song.prepend(top, overview, lane, rollWrap, phraseBar, stat, actions);

  // Settings sheet.
  const sheet = el('div', 'sheet');
  sheet.id = 'sheet';
  const done = el('button', 'done', 'Done');
  const head = el('div', 'sheethead');
  head.append(el('b', '', 'Settings'), done);
  const section = (title: string, ...nodes: Node[]) => {
    const s = el('section', '');
    s.append(el('h3', '', title), ...nodes);
    return s;
  };
  const speed = song.querySelector('.speed')!;
  const full = el('a', 'fullview', 'Switch to the full view');
  (full as HTMLAnchorElement).href = '?view=full';
  const hint = el('div', 'hint', 'Swipe sideways on the piano roll to move through the song (flick to coast), up or down to see higher or lower notes (tap the note names to fit them again). Drag along the waveform to jump. Press and hold on the roll, then drag, to make a phrase. Pinch to zoom. Tap a note to hear it and pick it; drag the picked note to move it (up or down: pitch, sideways: time), or its ends to make it shorter or longer. Piano: hear the notes on the piano instead of the vocal, and be graded on hitting them.');
  sheet.append(head,
    section('Sound', mode, speed, song.querySelector('.mixer')!),
    section('Piano roll', song.querySelector('.rollbar')!),
    section('Phrase & practice', phraseRow, grading),
    section('Hearing your take', hearRow),
    hint, full);
  const backdrop = el('div', 'backdrop');
  document.body.append(backdrop, sheet);
  const open = (on: boolean) => document.documentElement.classList.toggle('sheet-open', on);
  gear.onclick = () => open(true);
  done.onclick = backdrop.onclick = () => open(false);
  return true;
}

function el(tag: string, cls: string, text?: string) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}
