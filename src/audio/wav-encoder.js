import { TARGET_SAMPLE_RATE } from "../constants/app.js";

/** @param {Float32Array[]} chunks
 * @param {number} [sampleRate]
 * @param {number} [maxSeconds]
 * @returns {ArrayBuffer} */
export function encodeWavFromChunks(chunks, sampleRate = TARGET_SAMPLE_RATE, maxSeconds = 7200) {
  const maxSamples = sampleRate * maxSeconds;
  /** @type {Float32Array[]} */
  const normalizedChunks = [];
  let totalSamples = 0;

  for (const ch of chunks) {
    if (!ch || !ch.length) continue;
    const remaining = maxSamples - totalSamples;
    if (remaining <= 0) break;
    if (ch.length <= remaining) {
      normalizedChunks.push(ch);
      totalSamples += ch.length;
    } else {
      normalizedChunks.push(ch.subarray(0, remaining));
      totalSamples += remaining;
      break;
    }
  }

  const dataByteLength = totalSamples * 2;
  const buffer = new ArrayBuffer(44 + dataByteLength);
  const view = new DataView(buffer);

  /** @param {number} offset
   * @param {string} str */
  const writeString = (offset, str) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeString(0, "RIFF");
  view.setUint32(4, 36 + dataByteLength, true);
  writeString(8, "WAVE");
  writeString(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeString(36, "data");
  view.setUint32(40, dataByteLength, true);

  let offset = 44;
  for (const ch of normalizedChunks) {
    for (let i = 0; i < ch.length; i++) {
      const s = Math.max(-1, Math.min(1, ch[i]));
      const int16 = s < 0 ? s * 0x8000 : s * 0x7fff;
      view.setInt16(offset, int16, true);
      offset += 2;
    }
  }

  return buffer;
}
