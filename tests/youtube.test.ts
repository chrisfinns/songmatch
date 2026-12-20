import test from 'node:test';
import assert from 'node:assert/strict';
import { downloadPage, songTitle, youtubeId } from '../src/youtube.ts';

test('finds the video id in the usual YouTube links', () => {
  const id = 'AETFvQonfV8';
  for (const link of [
    `https://www.youtube.com/watch?v=${id}`,
    `https://youtube.com/watch?v=${id}&list=RD${id}&t=42s`,
    `youtube.com/watch?v=${id}`,
    `https://m.youtube.com/watch?v=${id}`,
    `https://music.youtube.com/watch?v=${id}&si=abc`,
    `https://youtu.be/${id}`,
    `https://youtu.be/${id}?si=xyz`,
    `https://www.youtube.com/shorts/${id}`,
    `https://www.youtube.com/embed/${id}`,
    `https://www.youtube.com/live/${id}?feature=share`,
    `https://www.sosyoutube.com/watch?v=${id}`,
    `  https://www.youtube.com/watch?v=${id}  `,
  ]) assert.equal(youtubeId(link), id, link);
});

test('rejects what isn’t a YouTube video link', () => {
  for (const text of [
    '',
    'hello',
    'https://www.youtube.com/',
    'https://www.youtube.com/@somechannel',
    'https://www.youtube.com/watch?v=short',
    'https://vimeo.com/123456789',
    'https://notyoutube.com/watch?v=AETFvQonfV8',
  ]) assert.equal(youtubeId(text), null, text);
});

test('the download page is the converter’s link for the video', () => {
  assert.equal(downloadPage('AETFvQonfV8'), 'https://www.sosyoutube.com/watch?v=AETFvQonfV8');
});

test('song titles lose video tags but keep what names the song', () => {
  const cases: [string, string][] = [
    ['Andy Grammer - "Don\'t Give Up On Me" [Official Video from the Five Feet Apart Film].mp3', 'Andy Grammer - "Don\'t Give Up On Me"'],
    ['Adele - Hello (Official Music Video).mp3', 'Adele - Hello'],
    ['Song (Lyrics).mp3', 'Song'],
    ['Song (Lyric Video) [HD].m4a', 'Song'],
    ['y2mate.com - Artist - Song (Official Audio)_320kbps.mp3', 'Artist - Song'],
    ['Artist - Song (feat. Someone).mp3', 'Artist - Song (feat. Someone)'],
    ['Artist - Song (Live at Wembley).mp3', 'Artist - Song (Live at Wembley)'],
    ['my take 3.wav', 'my take 3'],
    ['(Official Video).mp3', '(Official Video)'],
  ];
  for (const [file, title] of cases) assert.equal(songTitle(file), title, file);
});
