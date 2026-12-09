/*
 * Background script (Chrome: service worker, Firefox: background page).
 *
 * Receives download jobs from the content script. Photos, videos and GIF MP4s
 * are plain files and go straight to the downloads API (which can show a save
 * dialog in every browser). GIF conversions go through the processor first
 * (processor.js), which returns a blob: URL. Per-file results are reported back
 * over the port the content script opened for the job.
 */
'use strict';

const TAG = '[Twitter Media Assist]';
const DEFAULT_SETTINGS = {
  gifFormat: 'mp4',         // 'mp4' | 'gif' | 'both'
  includeQuoted: true,      // read by content.js: also download quoted posts' media
  askWhereToSave: false,    // show a save dialog for every file
  readableFilenames: true,  // user-postId-n.ext instead of X's media names
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.target === 'processor') return false; // meant for the offscreen document

  switch (message.cmd) {
    case 'processed': // from the offscreen document
      onProcessed(message);
      return false;

    case 'open-options':
      chrome.runtime.openOptionsPage();
      return false;

    default:
      return false;
  }
});

/**
 * One port per download job. The content script sends
 *   { items: [{ type: 'photo'|'video'|'animated_gif', url, ext, names: { readable, original } }] }
 * and receives { type: 'expected', count } followed by one
 * { type: 'status', filename, error, cancelled } per file.
 */
const ports = new Map(); // jobId -> port
let nextJobId = 1;

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'tma-download') return;
  const jobId = nextJobId++;
  ports.set(jobId, port);
  port.onDisconnect.addListener(() => ports.delete(jobId));
  port.onMessage.addListener(async ({ items }) => {
    try {
      const settings = await chrome.storage.sync.get(DEFAULT_SETTINGS);
      const outputs = planOutputs(items, settings);
      const job = { jobId, saveAs: settings.askWhereToSave };
      port.postMessage({ type: 'expected', count: outputs.length });
      for (const output of outputs) runOutput(output, job);
    } catch (e) {
      port.postMessage({ type: 'expected', count: 1 });
      report({ jobId }, '(job)', e);
    }
  });
});

function planOutputs(items, settings) {
  const outputs = [];
  for (const item of items) {
    const base = settings.readableFilenames ? item.names.readable : item.names.original;
    const isGif = item.type === 'animated_gif';
    if (!isGif || settings.gifFormat !== 'gif') {
      outputs.push({ filename: `${base}.${item.ext}`, url: item.url });
    }
    if (isGif && settings.gifFormat !== 'mp4') {
      outputs.push({ filename: `${base}.gif`, url: item.url, convertToGif: true });
    }
  }
  return outputs;
}

async function runOutput(output, job) {
  try {
    if (output.convertToGif) {
      await sendToProcessor({ cmd: 'gif', url: output.url, filename: output.filename, job });
      return; // result arrives in onProcessed
    }
    await download(output.url, output.filename, job);
    report(job, output.filename);
  } catch (e) {
    report(job, output.filename, e);
  }
}

async function onProcessed({ job, filename, blobUrl, error }) {
  if (error) {
    report(job, filename, error);
    return;
  }
  try {
    const downloadId = await download(blobUrl, filename, job);
    revokeWhenFinished(downloadId, blobUrl);
    report(job, filename);
  } catch (e) {
    sendToProcessor({ cmd: 'revoke', blobUrl }).catch(() => {});
    report(job, filename, e);
  }
}

async function download(url, filename, job) {
  try {
    return await chrome.downloads.download({
      url,
      filename,
      saveAs: job.saveAs,
      conflictAction: 'uniquify',
    });
  } catch (e) {
    if (/cancel/i.test(String((e && e.message) || e))) throw Object.assign(new Error('cancelled'), { cancelled: true });
    throw e;
  }
}

function revokeWhenFinished(downloadId, blobUrl) {
  if (downloadId == null) return;
  const listener = (delta) => {
    if (delta.id !== downloadId || !delta.state) return;
    if (delta.state.current === 'complete' || delta.state.current === 'interrupted') {
      chrome.downloads.onChanged.removeListener(listener);
      sendToProcessor({ cmd: 'revoke', blobUrl }).catch(() => {});
    }
  };
  chrome.downloads.onChanged.addListener(listener);
}

function report(job, filename, error) {
  const message = error && String(error.message || error);
  if (error && !error.cancelled) console.warn(TAG, 'failed:', filename, message);
  const port = ports.get(job.jobId);
  if (!port) return; // tab closed or navigated away
  try {
    port.postMessage({
      type: 'status',
      filename,
      cancelled: !!(error && error.cancelled),
      error: error && !error.cancelled ? message : null,
    });
  } catch (e) { /* port closed */ }
}

// ---------------------------------------------------------------------------
// Processor: in Firefox it lives in this background page (processor.js is
// loaded alongside); in Chrome it runs in an offscreen document.
// ---------------------------------------------------------------------------

const OFFSCREEN_URL = 'offscreen.html';
let creatingOffscreen = null;

async function sendToProcessor(message) {
  if (globalThis.TMAProcessor) {
    globalThis.TMAProcessor.handle(message, onProcessed);
    return;
  }
  await ensureOffscreenDocument();
  await chrome.runtime.sendMessage({ ...message, target: 'processor' });
}

async function ensureOffscreenDocument() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
  });
  if (contexts.length) return;
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: ['BLOBS'],
      justification: 'Convert GIF videos into GIF image files for download.',
    }).finally(() => { creatingOffscreen = null; });
  }
  await creatingOffscreen;
}
