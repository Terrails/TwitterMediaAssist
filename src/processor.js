/*
 * MP4 -> GIF conversion. Needs a document (video decoding, canvas) and blob URLs,
 * so it runs in Chrome's offscreen document (see offscreen.js) and directly in
 * Firefox's background page. The result comes back as a blob: URL, which the
 * background script hands to the downloads API.
 */
(() => {
  'use strict';

  const BLOB_URL_LIFETIME_MS = 10 * 60 * 1000; // fallback if the background never says "revoke"

  /**
   * message: { cmd: 'gif', url, filename, job } | { cmd: 'revoke', blobUrl }
   * deliver(result): called with { job, filename, blobUrl } or { job, filename, error }
   */
  async function handle(message, deliver) {
    if (message.cmd === 'revoke') {
      URL.revokeObjectURL(message.blobUrl);
      return;
    }
    if (message.cmd !== 'gif') return;

    const { url, filename, job } = message;
    try {
      const response = await fetch(url, { credentials: 'omit' });
      if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
      const gif = await mp4ToGif(await response.blob());
      const blobUrl = URL.createObjectURL(gif);
      setTimeout(() => URL.revokeObjectURL(blobUrl), BLOB_URL_LIFETIME_MS);
      deliver({ job, filename, blobUrl });
    } catch (e) {
      console.warn('[Twitter Media Assist]', 'GIF conversion failed', filename, e);
      deliver({ job, filename, error: String((e && e.message) || e) });
    }
  }

  const GIF_FRAME_DELAY_MS = 50; // 20 fps (GIF delays are in 1/100 s steps)
  const GIF_MAX_DIMENSION = 640; // downscale larger clips to keep files and memory sane

  function waitFor(target, event, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => cleanup(reject(new Error(`timed out waiting for ${event}`))), timeoutMs);
      const onEvent = () => cleanup(resolve());
      const onError = () => cleanup(reject(new Error(`video error while waiting for ${event}`)));
      function cleanup() {
        clearTimeout(timer);
        target.removeEventListener(event, onEvent);
        target.removeEventListener('error', onError);
      }
      target.addEventListener(event, onEvent);
      target.addEventListener('error', onError);
    });
  }

  async function mp4ToGif(mp4Blob) {
    const src = URL.createObjectURL(mp4Blob);
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    try {
      const loaded = waitFor(video, 'loadeddata');
      video.src = src;
      await loaded;

      const scale = Math.min(1, GIF_MAX_DIMENSION / Math.max(video.videoWidth, video.videoHeight));
      const width = Math.max(1, Math.round(video.videoWidth * scale));
      const height = Math.max(1, Math.round(video.videoHeight * scale));
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });

      const gif = new GifWriter(width, height);
      const step = GIF_FRAME_DELAY_MS / 1000;
      const duration = Number.isFinite(video.duration) ? video.duration : 0;
      for (let t = 0, frame = 0; t < duration || frame === 0; t += step, frame++) {
        const seeked = waitFor(video, 'seeked');
        video.currentTime = Math.min(t, duration);
        await seeked;
        ctx.drawImage(video, 0, 0, width, height);
        gif.addFrame(ctx.getImageData(0, 0, width, height).data, GIF_FRAME_DELAY_MS);
        if (frame % 4 === 3) await new Promise((r) => setTimeout(r)); // keep the page responsive
      }
      return new Blob([gif.finish()], { type: 'image/gif' });
    } finally {
      video.removeAttribute('src');
      video.load();
      URL.revokeObjectURL(src);
    }
  }

  /** Growable byte buffer. */
  class ByteWriter {
    constructor() {
      this.buffer = new Uint8Array(1 << 16);
      this.length = 0;
    }
    byte(b) {
      if (this.length === this.buffer.length) {
        const bigger = new Uint8Array(this.buffer.length * 2);
        bigger.set(this.buffer);
        this.buffer = bigger;
      }
      this.buffer[this.length++] = b;
    }
    u16(v) { this.byte(v & 0xff); this.byte((v >> 8) & 0xff); }
    bytes(list) { for (let i = 0; i < list.length; i++) this.byte(list[i]); }
    ascii(s) { for (let i = 0; i < s.length; i++) this.byte(s.charCodeAt(i)); }
    result() { return this.buffer.slice(0, this.length); }
  }

  /** Minimal animated GIF89a encoder: looping, 256-colour palette per frame. */
  class GifWriter {
    constructor(width, height) {
      this.width = width;
      this.height = height;
      this.out = new ByteWriter();
      const o = this.out;
      o.ascii('GIF89a');
      o.u16(width);
      o.u16(height);
      o.byte(0x00); // no global colour table (each frame has its own)
      o.byte(0);    // background colour index
      o.byte(0);    // pixel aspect ratio
      // NETSCAPE2.0 application extension: loop forever
      o.bytes([0x21, 0xff, 0x0b]);
      o.ascii('NETSCAPE2.0');
      o.bytes([0x03, 0x01, 0x00, 0x00, 0x00]);
    }

    addFrame(rgba, delayMs) {
      const o = this.out;
      const { palette, lookup } = quantize(rgba);
      const pixels = new Uint8Array(this.width * this.height);
      for (let i = 0, p = 0; p < pixels.length; i += 4, p++) {
        pixels[p] = lookup[((rgba[i] >> 3) << 10) | ((rgba[i + 1] >> 3) << 5) | (rgba[i + 2] >> 3)];
      }
      // Graphic control extension: frame delay, no transparency
      o.bytes([0x21, 0xf9, 0x04, 0x00]);
      o.u16(Math.round(delayMs / 10));
      o.bytes([0x00, 0x00]);
      // Image descriptor with a 256-entry local colour table
      o.byte(0x2c);
      o.u16(0);
      o.u16(0);
      o.u16(this.width);
      o.u16(this.height);
      o.byte(0x87);
      for (let i = 0; i < 256; i++) {
        const c = palette[i] || [0, 0, 0];
        o.bytes(c);
      }
      lzwEncode(pixels, o);
    }

    finish() {
      this.out.byte(0x3b); // trailer
      return this.out.result();
    }
  }

  /**
   * Median-cut quantization over a 15-bit (5 bits per channel) colour histogram.
   * Returns up to 256 palette colours and a lookup from 15-bit colour to palette index.
   */
  function quantize(rgba) {
    const histogram = new Uint32Array(32768);
    for (let i = 0; i < rgba.length; i += 4) {
      histogram[((rgba[i] >> 3) << 10) | ((rgba[i + 1] >> 3) << 5) | (rgba[i + 2] >> 3)]++;
    }
    const channel = (c, ch) => (ch === 0 ? c >> 10 : ch === 1 ? (c >> 5) & 31 : c & 31);

    function makeBox(colors) {
      let count = 0;
      const min = [31, 31, 31];
      const max = [0, 0, 0];
      for (const c of colors) {
        count += histogram[c];
        for (let ch = 0; ch < 3; ch++) {
          const v = channel(c, ch);
          if (v < min[ch]) min[ch] = v;
          if (v > max[ch]) max[ch] = v;
        }
      }
      const ranges = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
      const widest = ranges.indexOf(Math.max(...ranges));
      return { colors, count, widest, score: colors.length > 1 ? count * (ranges[widest] + 1) : 0 };
    }

    const used = [];
    for (let c = 0; c < 32768; c++) if (histogram[c]) used.push(c);
    const boxes = [makeBox(used)];

    while (boxes.length < 256) {
      let best = -1;
      for (let i = 0; i < boxes.length; i++) {
        if (boxes[i].score > 0 && (best < 0 || boxes[i].score > boxes[best].score)) best = i;
      }
      if (best < 0) break; // every box is a single colour
      const box = boxes[best];
      const ch = box.widest;
      box.colors.sort((a, b) => channel(a, ch) - channel(b, ch));
      // Split at the pixel-weighted median, keeping both halves non-empty.
      let acc = 0;
      let cut = 1;
      for (let i = 0; i < box.colors.length - 1; i++) {
        acc += histogram[box.colors[i]];
        cut = i + 1;
        if (acc >= box.count / 2) break;
      }
      boxes.splice(best, 1, makeBox(box.colors.slice(0, cut)), makeBox(box.colors.slice(cut)));
    }

    const lookup = new Uint8Array(32768);
    const palette = boxes.map((box, index) => {
      let r = 0, g = 0, b = 0;
      for (const c of box.colors) {
        const n = histogram[c];
        r += n * channel(c, 0);
        g += n * channel(c, 1);
        b += n * channel(c, 2);
        lookup[c] = index;
      }
      const toByte = (v) => Math.min(255, Math.round((v / box.count) * 8 + 4));
      return box.count ? [toByte(r), toByte(g), toByte(b)] : [0, 0, 0];
    });
    return { palette, lookup };
  }

  /** GIF LZW compression of 8-bit palette indices, written as data sub-blocks. */
  function lzwEncode(indices, out) {
    const MIN_CODE_SIZE = 8;
    const CLEAR = 1 << MIN_CODE_SIZE;
    const END = CLEAR + 1;
    out.byte(MIN_CODE_SIZE);

    const block = new Uint8Array(255);
    let blockLength = 0;
    const pushByte = (b) => {
      block[blockLength++] = b;
      if (blockLength === 255) {
        out.byte(255);
        out.bytes(block);
        blockLength = 0;
      }
    };

    let codeSize = MIN_CODE_SIZE + 1;
    let nextCode = END + 1;
    let bits = 0;
    let bitCount = 0;
    const emit = (code) => {
      bits |= code << bitCount;
      bitCount += codeSize;
      while (bitCount >= 8) {
        pushByte(bits & 0xff);
        bits >>>= 8;
        bitCount -= 8;
      }
    };

    let table = new Map();
    emit(CLEAR);
    let prefix = indices[0];
    for (let i = 1; i < indices.length; i++) {
      const k = indices[i];
      const key = (prefix << 8) | k;
      const code = table.get(key);
      if (code !== undefined) {
        prefix = code;
        continue;
      }
      emit(prefix);
      if (nextCode === 4096) {
        emit(CLEAR);
        table = new Map();
        nextCode = END + 1;
        codeSize = MIN_CODE_SIZE + 1;
      } else {
        if (nextCode >= 1 << codeSize) codeSize++;
        table.set(key, nextCode++);
      }
      prefix = k;
    }
    emit(prefix);
    emit(END);
    if (bitCount > 0) pushByte(bits & 0xff);
    if (blockLength) {
      out.byte(blockLength);
      out.bytes(block.subarray(0, blockLength));
    }
    out.byte(0); // block terminator
  }

  globalThis.TMAProcessor = { handle, GifWriter };
})();
