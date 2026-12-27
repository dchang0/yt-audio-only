/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const DEFAULTS = {
  audioOnly: false,
  blockVideoRequests: true,
  debugLogs: false,
  dataSavedBytes: 0,
};
const DATA_SAVED_KEY = 'dataSavedBytes';
const DATA_SAVED_FLUSH_MS = 1000;

const AUDIO_ITAGS = new Set([139, 140, 141, 171, 249, 250, 251, 256, 258]);

let audioOnlyCache = null;
let blockVideosCache = true;
let debugLogging = false;
let cacheReady = false;
let savedBytesCache = 0;
let pendingSavedBytes = 0;
let savedBytesFlushTimer = null;
let savedBytesWriteCount = 0;
let savedBytesSaveChain = Promise.resolve();
const countedFullLengthKeys = new Set();

// tabId -> Set of active frameIds that currently need video blocking.
const activeFrames = new Map();
const sessionArea = browser.storage.session || null;

function bgLog(...args) {
  if (debugLogging) console.log('[YAO bg]', ...args);
}

async function persistActiveFrames() {
  if (!sessionArea) return;
  const serialized = {};
  for (const [tabId, frames] of activeFrames) {
    if (frames.size) serialized[String(tabId)] = Array.from(frames);
  }
  try {
    await sessionArea.set({ yaoActiveFrames: serialized });
  } catch (err) { /* ignore */ }
}

const initialized = (async () => {
  try {
    const stored = await browser.storage.local.get(DEFAULTS);
    audioOnlyCache = stored.audioOnly === true;
    blockVideosCache = stored.blockVideoRequests !== false;
    debugLogging = stored.debugLogs === true;
    savedBytesCache = Math.max(0, Number(stored.dataSavedBytes) || 0);
  } catch (err) {
    audioOnlyCache = false;
    blockVideosCache = true;
  }

  if (sessionArea) {
    try {
      const data = await sessionArea.get('yaoActiveFrames');
      const map = data?.yaoActiveFrames;
      if (map && typeof map === 'object') {
        for (const [tabKey, frameList] of Object.entries(map)) {
          const tabId = Number(tabKey);
          if (!Number.isFinite(tabId) || !Array.isArray(frameList)) continue;
          const frames = new Set(frameList.map(Number).filter(Number.isFinite));
          if (frames.size) activeFrames.set(tabId, frames);
        }
      }
    } catch (err) { /* ignore */ }
  }
  cacheReady = true;
  return true;
})();

browser.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (Object.prototype.hasOwnProperty.call(changes, 'audioOnly')) {
    audioOnlyCache = changes.audioOnly.newValue === true;
  }
  if (Object.prototype.hasOwnProperty.call(changes, 'blockVideoRequests')) {
    blockVideosCache = changes.blockVideoRequests.newValue !== false;
  }
  if (Object.prototype.hasOwnProperty.call(changes, 'debugLogs')) {
    debugLogging = changes.debugLogs.newValue === true;
  }
  if (Object.prototype.hasOwnProperty.call(changes, DATA_SAVED_KEY)) {
    const next = Math.max(0, Number(changes[DATA_SAVED_KEY].newValue) || 0);
    if (!pendingSavedBytes && !savedBytesFlushTimer && !savedBytesWriteCount) {
      savedBytesCache = next;
    }
  }
});

browser.runtime.onInstalled.addListener(({ reason }) => {
  if (reason !== 'install') return;
  const keys = Object.keys(DEFAULTS);
  browser.storage.local.get(keys).then((stored) => {
    const missing = {};
    for (const key of keys) {
      if (!Object.prototype.hasOwnProperty.call(stored, key)) {
        missing[key] = DEFAULTS[key];
      }
    }
    if (Object.keys(missing).length) return browser.storage.local.set(missing);
    return undefined;
  }).catch(() => {});
});

// Content scripts tell the background when a frame needs video requests blocked
// and report estimated bytes saved during audio-only playback.
browser.runtime.onMessage.addListener((message, sender) => {
  if (!message) return undefined;
  if (message.type === 'yao-data-saved') {
    const bytes = Number(message.bytes);
    if (Number.isFinite(bytes) && bytes > 0) addSavedBytes(bytes);
    return Promise.resolve({ ok: true });
  }
  if (message.type !== 'yao-activity') return undefined;
  const tabId = sender.tab?.id;
  if (typeof tabId !== 'number' || tabId < 0) return Promise.resolve({ ok: false });

  const frameId = typeof sender.frameId === 'number' ? sender.frameId : 0;
  let frames = activeFrames.get(tabId);
  if (message.active) {
    if (!frames) {
      frames = new Set();
      activeFrames.set(tabId, frames);
    }
    frames.add(frameId);
  } else if (frames) {
    frames.delete(frameId);
    if (!frames.size) activeFrames.delete(tabId);
  }
  bgLog('activity:', { tabId, frameId, active: !!message.active, frames: activeFrames.get(tabId)?.size || 0 });
  persistActiveFrames();
  return Promise.resolve({ ok: true });
});

try {
  browser.tabs.onRemoved.addListener((tabId) => {
    if (activeFrames.delete(tabId)) persistActiveFrames();
  });
} catch (err) { /* tabs.onRemoved is optional */ }

function isTabActive(tabId) {
  const frames = activeFrames.get(tabId);
  return !!(frames && frames.size > 0);
}

function isYouTubeDocument(details) {
  const source = details.documentUrl || details.originUrl || '';
  if (!source) return true;
  try {
    const host = new URL(source).hostname;
    return host === 'youtube.com' || host.endsWith('.youtube.com');
  } catch (err) {
    return false;
  }
}

function estimateBlockedBytes(url) {
  try {
    const parsed = new URL(url);
    const clen = Number(parsed.searchParams.get('clen'));
    const totalLength = Number.isFinite(clen) && clen > 0 ? clen : 0;
    const range = parsed.searchParams.get('range');
    if (range) {
      const match = /^(\d+)-(\d*)$/.exec(range);
      if (match) {
        const start = Number(match[1]);
        const end = match[2] ? Number(match[2]) : totalLength - 1;
        if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
          return end - start + 1;
        }
      }
    }
    // Without a byte range, clen describes the whole media file. Count it
    // only once per format so repeated blocked requests do not multiply it.
    if (totalLength > 0) {
      const key = [
        parsed.searchParams.get('id') || '',
        parsed.searchParams.get('itag') || '',
        totalLength,
      ].join('|');
      if (countedFullLengthKeys.has(key)) return 0;
      if (countedFullLengthKeys.size >= 1000) countedFullLengthKeys.clear();
      countedFullLengthKeys.add(key);
      return totalLength;
    }
  } catch (err) { /* ignore */ }
  return 0;
}

function flushSavedBytes() {
  savedBytesFlushTimer = null;
  const amount = pendingSavedBytes;
  pendingSavedBytes = 0;
  if (!amount) return;

  savedBytesCache = Math.max(0, Number(savedBytesCache) || 0) + amount;
  const value = savedBytesCache;
  savedBytesWriteCount++;
  savedBytesSaveChain = savedBytesSaveChain
    .catch(() => {})
    .then(() => browser.storage.local.set({ [DATA_SAVED_KEY]: value }))
    .catch((err) => { bgLog('could not persist data counter:', err); })
    .finally(() => { savedBytesWriteCount = Math.max(0, savedBytesWriteCount - 1); });
}

function addSavedBytes(bytes) {
  if (!(bytes > 0)) return;
  pendingSavedBytes += bytes;
  if (savedBytesFlushTimer) return;
  savedBytesFlushTimer = setTimeout(flushSavedBytes, DATA_SAVED_FLUSH_MS);
}

function isVideoOnlyMediaRequest(url) {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname;
    if (host !== 'googlevideo.com' && !host.endsWith('.googlevideo.com')) return false;

    const mime = (parsed.searchParams.get('mime') || '').toLowerCase();
    if (mime.startsWith('audio/')) return false;
    if (mime.startsWith('video/')) return true;

    const itagValue = parsed.searchParams.get('itag');
    if (itagValue) return !AUDIO_ITAGS.has(Number(itagValue));
    return false;
  } catch (err) {
    return false;
  }
}

browser.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.tabId < 0) return {};

    const decide = () => {
      if (!audioOnlyCache || !blockVideosCache) return {};
      if (!isTabActive(details.tabId)) return {};
      if (!isYouTubeDocument(details)) return {};
      if (!isVideoOnlyMediaRequest(details.url)) return {};
      bgLog('blocked video request in tab', details.tabId);
      addSavedBytes(estimateBlockedBytes(details.url));
      return { cancel: true };
    };

    if (cacheReady) return decide();
    return initialized.then(decide);
  },
  { urls: ['*://*.googlevideo.com/*'] },
  ['blocking']
);
