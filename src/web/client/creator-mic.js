// AudioContext resamples the device to 16 kHz. Deliver one 80 ms packet at a
// time and leave the output silent to avoid monitoring the microphone.
class CreatorMic extends AudioWorkletProcessor {
  samples = new Int16Array(1280);
  count = 0;
  process(inputs) {
    const channel = inputs[0]?.[0];
    if (channel) for (const sample of channel) {
      this.samples[this.count++] = Math.max(-32768, Math.min(32767, sample * 32768));
      if (this.count === this.samples.length) {
        const buffer = this.samples.buffer;
        this.port.postMessage(new Uint8Array(buffer), [buffer]);
        this.samples = new Int16Array(1280);
        this.count = 0;
      }
    }
    return true;
  }
}
registerProcessor("creator-mic", CreatorMic);
