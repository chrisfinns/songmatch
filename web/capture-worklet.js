// Audio-thread tap for the microphone: forwards blocks to the main thread
// with the context frame they start at, so a take lines up with playback.
// (Adapted from pitchmatch's js/worklet.js.)
class Capture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.on = true;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) this.port.postMessage({ frame: currentFrame, data: ch.slice() });
    return true;
  }
}
registerProcessor('songmatch-capture', Capture);
