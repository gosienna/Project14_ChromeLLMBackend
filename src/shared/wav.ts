// 16-bit PCM WAV encoding for chat audio: every provider that hears audio accepts WAV, so the chat
// re-encodes uploads and recordings to 16 kHz mono before sending them.

/** Sample rate the chat sends audio at: what speech models are trained on, 32 KB a second. */
export const WAV_RATE = 16_000;

/** A mono WAV file of `samples` (floats in -1..1, clipped) at `rate`. */
export function encodeWav(samples: Float32Array, rate: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(44 + samples.length * 2);
  const v = new DataView(out.buffer);
  const ascii = (at: number, s: string) => [...s].forEach((c, i) => v.setUint8(at + i, c.charCodeAt(0)));
  ascii(0, "RIFF");
  v.setUint32(4, 36 + samples.length * 2, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  v.setUint32(16, 16, true); // fmt chunk size
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true); // byte rate
  v.setUint16(32, 2, true); // block align
  v.setUint16(34, 16, true); // bits per sample
  ascii(36, "data");
  v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return out;
}

/** Seconds of audio in a WAV from encodeWav, by its byte length. */
export const wavSeconds = (bytes: number, rate = WAV_RATE) => Math.max(0, bytes - 44) / (rate * 2);
