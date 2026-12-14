// Signalsmith Stretch (MIT, npm "signalsmith-stretch"): slows playback down
// without changing pitch. The app loads it at runtime from dist/, only once you
// pick a speed below 100%.
//
// One fix on the way: its schedule() drops every change after *now*, so a
// start followed by a stop, both in the future, loses the start. Patched to drop
// only the changes at or after the new one, which is what its README says.
import { readFileSync, writeFileSync } from 'node:fs';

const SRC = 'node_modules/signalsmith-stretch/SignalsmithStretch.mjs';

const FIXED = `schedule: (objIn, adjustPrevious) => {
					// Patched by SongMatch: replace only changes at or after this one.
					let outputTime = ('outputTime' in objIn) ? objIn.outputTime : ('output' in objIn) ? objIn.output : currentTime;

					let latestSegment = this.timeMap[this.timeMap.length - 1];
					while (this.timeMap.length && this.timeMap[this.timeMap.length - 1].output >= outputTime) {
						latestSegment = this.timeMap.pop();
					}

					let obj = Object.assign({}, latestSegment);
					Object.assign(obj, {
						input: null,
						output: outputTime,
					});
					Object.assign(obj, objIn);
					if (obj.input === null) {
						let rate = (latestSegment.active ? latestSegment.rate : 0);
						obj.input = latestSegment.input + (obj.output - latestSegment.output)*rate;
					}
					this.timeMap.push(obj);

					if (adjustPrevious && this.timeMap.length > 1) {
						let previous = this.timeMap[this.timeMap.length - 2];
						if (previous.output < currentTime) {
							let rate = (previous.active ? previous.rate : 0);
							previous.input += (currentTime - previous.output)*rate;
							previous.output = currentTime;
						}
						previous.rate = (obj.input - previous.input)/(obj.output - previous.output);
					}

					// Only changes already in the past are retired.
					let currentMapSegment = this.timeMap[0];
					while (this.timeMap.length > 1 && this.timeMap[1].output <= currentTime) {
						this.timeMap.shift();
						currentMapSegment = this.timeMap[0];
					}
					let rate = (currentMapSegment.active ? currentMapSegment.rate : 0);
					let inputTime = currentMapSegment.input + (currentTime - currentMapSegment.output)*rate;
					this.timeIntervalCounter = this.timeIntervalSamples;
					this.port.postMessage(['time', inputTime]);

					return obj;
				},
				`;

export function patchedStretch() {
  const src = readFileSync(SRC, 'utf8');
  const re = /schedule: \(objIn, adjustPrevious\) => \{[\s\S]*?\n\s*(?=dropBuffers:)/g;
  const hits = src.match(re) ?? [];
  if (hits.length !== 1) throw new Error(`signalsmith-stretch: expected one schedule() to patch, found ${hits.length}`);
  return src.replace(re, FIXED);
}

export function writeStretch(to) {
  writeFileSync(to, patchedStretch());
}
