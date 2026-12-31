/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const STORAGE_KEY = 'audioOnly';
const DATA_SAVED_KEY = 'dataSavedBytes';
const AUDIO_ITAG_PRIORITY = [139, 249, 140, 250, 251, 171, 141, 256, 258];
const PLAYER_API_KEY = 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8';
const PLAYER_REQUEST_TIMEOUT_MS = 8000;
const PAGE_RESPONSE_WAIT_MS = 4000;
const RECOVERY_MAX_ATTEMPTS = 2;
const RECOVERY_COOLDOWN_MS = 3000;
const STALL_RECOVERY_MS = 8000;

const ICON_AUDIO_CONE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path class="yao-scoop" d="M6.8 12.6a5.5 5.5 0 1 1 10.4 0" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><path d="M6.8 12.6a12 12 0 0 1 10.4 0M8.2 15.4a8.5 8.5 0 0 1 7.6 0M9.6 18.2a5.5 5.5 0 0 1 4.8 0M11 20.8a2.1 2.1 0 0 1 2 0" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/></svg>';

let debugLogs = false;

function logInfo(...args) {
  if (debugLogs) console.log('[YAO]', ...args);
}

function logWarn(...args) {
  console.warn('[YAO]', ...args);
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

// Runtime mode for this tab. The stored value is only the default for newly
// loaded pages; changing it in another tab must not alter playback here.
let audioOnly = false;
let storedAudioOnly = false;
let dataSavedBytes = 0;
let pendingSavedBytesReport = 0;
let lastSavedSampleWall = 0;
let lastSavedSampleMedia = 0;
let storageLoaded = false;
let reportedActive = null;
let reportedActivityPromise = Promise.resolve();
let reportedActivityToken = 0;
let fallbackNoticeId = null;

let lastVideoId = null;
let generation = 0;
let activeFetchController = null;
let resolvingVideoId = null;
let failedVideoId = null;
let failedReason = null;
let pausedByUsFor = null;

let audioState = emptyAudioState();
let recovery = emptyRecovery();
let stallTimer = null;
let visitorData = null;
let baseJsPromise = null;
let baseJsInfo = null;
let qualityMenuToken = 0;
let lastUserPauseAt = 0;
let pendingPlayControlWasPaused = null;
let gestureWaitCleanup = null;

function emptyAudioState(videoId = null) {
  return {
    videoId,
    url: null,
    itag: null,
    bitrate: null,
    videoBitrate: 0,
    trackId: null,
    trackName: null,
    playerTrackId: null,
    playerTrackName: null,
    resolvedAt: 0,
  };
}

function emptyRecovery(videoId = null) {
  return {
    videoId,
    attempts: 0,
    lastAttemptAt: 0,
    timerId: null,
    inFlight: false,
    resumePlayback: false,
  };
}

function clearRecoveryTimer() {
  if (recovery.timerId) {
    clearTimeout(recovery.timerId);
    recovery.timerId = null;
  }
}

function clearStallTimer() {
  if (stallTimer) {
    clearTimeout(stallTimer);
    stallTimer = null;
  }
}

// ---------------------------------------------------------------------------
// Storage sync
// ---------------------------------------------------------------------------

function loadStoredFlag() {
  return browser.storage.local.get([STORAGE_KEY, 'debugLogs', DATA_SAVED_KEY])
    .then((result) => {
      storedAudioOnly = result[STORAGE_KEY] === true;
      audioOnly = storedAudioOnly;
      debugLogs = result.debugLogs === true;
      dataSavedBytes = Math.max(0, Number(result[DATA_SAVED_KEY]) || 0);
      storageLoaded = true;
      syncButtons();
      return audioOnly;
    })
    .catch((err) => {
      storageLoaded = true;
      logWarn('could not read storage:', err);
      return false;
    });
}

browser.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (Object.prototype.hasOwnProperty.call(changes, 'debugLogs')) {
    debugLogs = changes.debugLogs.newValue === true;
  }
  if (Object.prototype.hasOwnProperty.call(changes, DATA_SAVED_KEY)) {
    dataSavedBytes = Math.max(0, Number(changes[DATA_SAVED_KEY].newValue) || 0);
    syncButtons();
  }
  if (!Object.prototype.hasOwnProperty.call(changes, STORAGE_KEY)) return;
  storedAudioOnly = changes[STORAGE_KEY].newValue === true;
  logInfo('stored audio-only default synced from another tab:', storedAudioOnly);
});

function hasPlayerContext() {
  return window === window.top || !!document.getElementById('movie_player') || !!getMediaElement();
}

function reportActivity(active) {
  const next = active === true;
  if (next === reportedActive) return reportedActivityPromise;
  reportedActive = next;
  const token = ++reportedActivityToken;
  let pending;
  try {
    pending = browser.runtime.sendMessage({ type: 'yao-activity', active: next });
  } catch (err) {
    if (token === reportedActivityToken) reportedActive = null;
    reportedActivityPromise = Promise.resolve();
    return reportedActivityPromise;
  }
  reportedActivityPromise = Promise.resolve(pending)
    .catch(() => { if (token === reportedActivityToken) reportedActive = null; })
    .then(() => {});
  return reportedActivityPromise;
}

function showToast(message) {
  try {
    const existing = document.getElementById('yao-toast');
    if (existing) existing.remove();
    const toast = document.createElement('div');
    toast.id = 'yao-toast';
    toast.className = 'yao-toast';
    toast.textContent = message;
    document.body.appendChild(toast);
    setTimeout(() => { if (toast.isConnected) toast.remove(); }, 4500);
  } catch (err) { /* ignore */ }
}

// ---------------------------------------------------------------------------
// DOM helpers
// ---------------------------------------------------------------------------

function getMediaElement() {
  const main = document.querySelector('#movie_player video.html5-main-video') ||
    document.querySelector('#movie_player video');
  if (main) return main;
  const videos = Array.from(document.querySelectorAll('video.html5-main-video, video'));
  if (!videos.length) return null;
  return videos.find((video) => !video.paused && !video.ended) || videos[0];
}

function getCurrentVideoId() {
  let playerId = null;
  try {
    const player = document.getElementById('movie_player');
    const raw = player && player.wrappedJSObject;
    if (raw && typeof raw.getVideoData === 'function') {
      playerId = raw.getVideoData()?.video_id || null;
    }
  } catch (err) { /* player not ready */ }

  const urlId = new URLSearchParams(location.search).get('v');
  if (urlId && urlId !== playerId) return urlId;
  return playerId || urlId || null;
}

function videoUsesAudioSource(video) {
  if (!video || !audioState.url) return false;
  const src = video.currentSrc || video.src || '';
  if (!src || src.startsWith('blob:')) return false;
  return video.dataset.yaoAudioUrl === audioState.url || video.src === audioState.url || video.currentSrc === audioState.url;
}

function isMobileLayout() {
  return location.hostname === 'm.youtube.com' || navigator.userAgent.includes('Mobile');
}

function urlHasN(url) {
  try {
    return new URL(url).searchParams.has('n');
  } catch (err) {
    return false;
  }
}

// ---------------------------------------------------------------------------
// UI: desktop player button and mobile floating button
// ---------------------------------------------------------------------------

function formatDataSize(bytes) {
  const value = Math.max(0, Number(bytes) || 0);
  if (value < 1024) return `${Math.round(value)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let size = value / 1024;
  let unit = 0;
  while (unit < units.length - 1) {
    const rounded = size >= 100 ? Math.round(size) : Number(size.toFixed(1));
    if (rounded < 1024) break;
    size /= 1024;
    unit++;
  }
  return `${size >= 100 ? Math.round(size) : size.toFixed(1)} ${units[unit]}`;
}

function flushSavedBytesReport() {
  const amount = Math.floor(pendingSavedBytesReport);
  if (amount <= 0) return;
  pendingSavedBytesReport -= amount;
  try {
    const pending = browser.runtime.sendMessage({ type: 'yao-data-saved', bytes: amount });
    if (pending && typeof pending.catch === 'function') {
      pending.catch(() => { pendingSavedBytesReport += amount; });
    }
  } catch (err) {
    pendingSavedBytesReport += amount;
  }
}

function resetSavedTracking() {
  lastSavedSampleWall = 0;
  lastSavedSampleMedia = 0;
  flushSavedBytesReport();
}

function recordPlaybackSavings(video) {
  if (!video || video !== getMediaElement() || !audioOnly || !videoUsesAudioSource(video)) {
    resetSavedTracking();
    return;
  }
  if (video.paused || video.seeking || video.ended) {
    lastSavedSampleWall = 0;
    lastSavedSampleMedia = video.currentTime;
    flushSavedBytesReport();
    return;
  }

  const mediaTime = video.currentTime;
  const now = Date.now();
  if (!lastSavedSampleWall) {
    lastSavedSampleWall = now;
    lastSavedSampleMedia = mediaTime;
    return;
  }

  const wallDelta = (now - lastSavedSampleWall) / 1000;
  const mediaDelta = mediaTime - lastSavedSampleMedia;
  lastSavedSampleWall = now;
  lastSavedSampleMedia = mediaTime;
  if (!(mediaDelta > 0)) return;

  const rate = Number(video.playbackRate) || 1;
  if (mediaDelta > Math.max(wallDelta * Math.max(1, rate) * 2, 2)) return;

  const audioBitrate = Number(audioState.bitrate) || 128000;
  const videoBitrate = Number(audioState.videoBitrate) || 0;
  const savedBps = videoBitrate - audioBitrate;
  if (!(savedBps > 0)) return;

  pendingSavedBytesReport += (mediaDelta * savedBps) / 8;
  if (pendingSavedBytesReport >= 1024) flushSavedBytesReport();
}

function syncButtons() {
  const unavailable = !!(fallbackNoticeId && fallbackNoticeId === lastVideoId);
  const buttons = document.querySelectorAll('#yao-toggle, #yao-float');
  const savedText = ` · ${formatDataSize(dataSavedBytes)} data saved`;
  for (const button of buttons) {
    button.setAttribute('aria-pressed', audioOnly ? 'true' : 'false');
    button.classList.toggle('yao-unavailable', unavailable);
    const label = unavailable
      ? 'Audio-only unavailable for this video'
      : (audioOnly ? 'Disable audio-only mode' : 'Enable audio-only mode');
    const titleText = unavailable
      ? 'Audio-only unavailable for this video'
      : (audioOnly ? 'Audio-only: on' : 'Audio-only: off');
    button.setAttribute('aria-label', label);
    button.title = titleText + savedText;
  }
}

function updateMobileVisibility() {
  const button = document.getElementById('yao-float');
  if (!button) return;
  const isMobileHome = location.hostname === 'm.youtube.com'
    && (location.pathname === '/' || location.pathname === '')
    && !location.search;
  button.classList.toggle('yao-float-hidden', isMobileHome);
}

function removeDuplicateButtons() {
  for (const id of ['yao-toggle', 'yao-float']) {
    const buttons = document.querySelectorAll('#' + id);
    for (let i = 1; i < buttons.length; i++) {
      buttons[i].remove();
    }
  }
}

function createDesktopButton() {
  removeDuplicateButtons();
  if (document.getElementById('yao-toggle')) return true;
  const leftControls = document.querySelector('.ytp-right-controls-left');
  const rightControls = document.querySelector('.ytp-right-controls');
  const anchor = leftControls || rightControls;
  if (!anchor) return false;

  const button = document.createElement('button');
  button.id = 'yao-toggle';
  button.type = 'button';
  button.className = 'yao-toggle ytp-button';
  button.innerHTML = ICON_AUDIO_CONE;

  if (leftControls && leftControls.parentNode) {
    leftControls.parentNode.insertBefore(button, leftControls);
  } else {
    rightControls.prepend(button);
  }
  syncButtons();
  return true;
}

function createMobileButton() {
  if (!document.body) return false;
  removeDuplicateButtons();
  if (document.getElementById('yao-float')) return true;
  const button = document.createElement('button');
  button.id = 'yao-float';
  button.type = 'button';
  button.className = 'yao-float';
  button.innerHTML = ICON_AUDIO_CONE;
  document.body.appendChild(button);
  syncButtons();
  updateMobileVisibility();
  return true;
}

let ensureToggleButtonPromise = null;

function ensureToggleButton() {
  if (!ensureToggleButtonPromise) {
    ensureToggleButtonPromise = createToggleButtonWhenReady().finally(() => {
      ensureToggleButtonPromise = null;
    });
  }
  return ensureToggleButtonPromise;
}

async function createToggleButtonWhenReady() {
  removeDuplicateButtons();
  if (document.getElementById('yao-toggle') || document.getElementById('yao-float')) {
    updateMobileVisibility();
    return;
  }

  const playerDeadline = Date.now() + (window === window.top ? 8000 : 3000);
  while (!document.getElementById('movie_player')) {
    if (Date.now() > playerDeadline) return;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }

  if (isMobileLayout()) {
    const bodyDeadline = Date.now() + 5000;
    while (!document.body && Date.now() < bodyDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    createMobileButton();
    return;
  }

  const controlsDeadline = Date.now() + 5000;
  while (!document.querySelector('.ytp-right-controls-left') && !document.querySelector('.ytp-right-controls')) {
    if (Date.now() > controlsDeadline) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  createDesktopButton();
}

async function handleToggleClick(button) {
  if (!storageLoaded) await loadStoredFlag();

  audioOnly = !audioOnly;
  storedAudioOnly = audioOnly;
  syncButtons();
  button.disabled = true;
  setTimeout(() => {
    if (button.isConnected) button.disabled = false;
  }, 1500);

  browser.storage.local.set({ [STORAGE_KEY]: audioOnly }).catch((err) => {
    logWarn('could not save audio-only flag:', err);
  });

  logInfo('toggle clicked; audio-only now:', audioOnly);
  if (audioOnly) {
    qualityMenuToken++;
    const videoId = getCurrentVideoId();
    failedVideoId = null;
    failedReason = null;
    fallbackNoticeId = null;
    syncButtons();
    if (videoId) startAudioFlow(videoId, true);
  } else {
    restoreVideoPlayback();
  }
}

document.addEventListener('click', (event) => {
  const target = event.target;
  if (!target || typeof target.closest !== 'function') return;
  const button = target.closest('#yao-toggle, #yao-float');
  if (!button || button.disabled) return;
  handleToggleClick(button);
}, true);

// Record play/pause intent on pointerdown too, since touch/mobile YouTube can
// toggle playback before the subsequent click event fires.
document.addEventListener('pointerdown', (event) => {
  const target = event.target;
  if (!target || typeof target.closest !== 'function') return;
  if (!target.closest('.ytp-play-button, .ytp-large-play-button, .ytp-cued-thumbnail-overlay')) return;
  const video = getMediaElement();
  pendingPlayControlWasPaused = {
    time: Date.now(),
    wasPaused: !video || video.paused,
  };
}, true);

// If YouTube's play button does not start an already loaded audio source, try
// resuming it shortly after the click (still within the user-activation window).
document.addEventListener('click', (event) => {
  const target = event.target;
  if (!target || typeof target.closest !== 'function') return;
  if (!target.closest('.ytp-play-button, .ytp-large-play-button, .ytp-cued-thumbnail-overlay')) return;
  // The play button is a toggle. Only resume if playback was paused before the
  // click; otherwise the click was an intentional pause and must not be undone.
  const videoBeforeClick = getMediaElement();
  let wasPausedBeforeClick = !videoBeforeClick || videoBeforeClick.paused;
  if (pendingPlayControlWasPaused && Date.now() - pendingPlayControlWasPaused.time < 1000) {
    wasPausedBeforeClick = pendingPlayControlWasPaused.wasPaused;
  }
  pendingPlayControlWasPaused = null;
  if (!wasPausedBeforeClick) {
    lastUserPauseAt = Date.now();
    return;
  }
  if (!audioOnly) return;
  setTimeout(() => {
    if (!audioOnly) return;
    const video = getMediaElement();
    if (video && video.paused && videoUsesAudioSource(video)) {
      logInfo('play click detected; resuming loaded audio source');
      resumePlayback(video);
    }
  }, 180);
}, true);

// Selecting a resolution in YouTube's quality menu leaves audio-only mode.
document.addEventListener('click', (event) => {
  if (!audioOnly) return;
  const target = event.target;
  if (!target || typeof target.closest !== 'function') return;
  const item = target.closest('.ytp-settings-menu .ytp-menuitem[aria-checked]');
  if (!item) return;
  const label = ((item.querySelector('.ytp-menuitem-label')?.textContent) || item.textContent || '').trim();
  if (!/\d{3,4}\s*[pP]|\bauto\b|automatique|automático|自动|自動|자동|auto\s*\(/i.test(label)) return;
  logInfo('resolution selected from quality menu; disabling audio-only:', label);
  audioOnly = false;
  browser.storage.local.set({ [STORAGE_KEY]: false }).catch(() => {});
  syncButtons();
}, true);

// ---------------------------------------------------------------------------
// Page player response and custom client fallback
// ---------------------------------------------------------------------------

function pageResponseFor(videoId) {
  const acceptable = (response) => {
    if (!response || !response.streamingData) return false;
    const responseId = response.videoDetails?.videoId;
    return !responseId || !videoId || responseId === videoId;
  };

  try {
    const player = document.getElementById('movie_player')?.wrappedJSObject;
    if (player && typeof player.getPlayerResponse === 'function') {
      const response = player.getPlayerResponse();
      if (acceptable(response)) return response;
    }
  } catch (err) { /* ignore */ }

  try {
    const pageWindow = window.wrappedJSObject;
    if (pageWindow && acceptable(pageWindow.ytInitialPlayerResponse)) {
      return pageWindow.ytInitialPlayerResponse;
    }
  } catch (err) { /* ignore */ }

  return null;
}

async function awaitPageResponse(videoId, gen, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (gen !== generation) return null;
    const response = pageResponseFor(videoId);
    if (response) return response;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return null;
}

function playerOrigin() {
  return location.hostname === 'm.youtube.com' ? 'https://m.youtube.com' : 'https://www.youtube.com';
}

function clientDescription(kind) {
  if (kind === 'ios') {
    return {
      clientName: 'IOS',
      clientVersion: '21.02.3',
      deviceMake: 'Apple',
      deviceModel: 'iPhone16,2',
      userAgent: 'com.google.ios.youtube/21.02.3 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)',
      osName: 'iPhone',
      osVersion: '18.3.2.22D82',
      visitorData,
    };
  }
  return {
    clientName: 'VISIONOS',
    clientVersion: '1.02',
    deviceMake: 'Apple',
    deviceModel: 'RealityDevice17,1',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
    osName: 'visionOS',
    osVersion: '26.5.23O47',
    visitorData,
  };
}

async function requestPlayerInfo(videoId, kind, externalSignal) {
  const origin = playerOrigin();
  const body = {
    context: { client: clientDescription(kind) },
    videoId,
  };
  if (kind === 'ios') {
    body.attestationRequest = { omitBotguardData: true };
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, PLAYER_REQUEST_TIMEOUT_MS);
  const relayAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener('abort', relayAbort, { once: true });
  }

  try {
    const response = await fetch(`${origin}/youtubei/v1/player?key=${PLAYER_API_KEY}`, {
      method: 'POST',
      mode: 'cors',
      credentials: 'include',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'X-Origin': origin,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) {
      logWarn('player request failed:', response.status);
      return null;
    }
    return await response.json();
  } catch (err) {
    if (externalSignal?.aborted) return null;
    if (timedOut) logWarn('player request timed out');
    else logWarn('player request error:', err);
    return null;
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', relayAbort);
  }
}

function responseHasAudio(response) {
  return collectAudioGroups(response).length > 0;
}

async function fetchCustomPlayerInfo(videoId, gen) {
  if (activeFetchController) {
    try { activeFetchController.abort(); } catch (err) { /* ignore */ }
  }
  const controller = new AbortController();
  activeFetchController = controller;
  const signal = controller.signal;

  try {
    let info = await requestPlayerInfo(videoId, 'visionos', signal);
    if (gen !== generation) return null;
    if (info && responseHasAudio(info)) return info;

    const nextVisitor = info?.responseContext?.visitorData;
    if (nextVisitor && nextVisitor !== visitorData) {
      visitorData = nextVisitor;
      logInfo('retrying custom player request with visitorData');
      info = await requestPlayerInfo(videoId, 'visionos', signal);
      if (gen !== generation) return null;
      if (info && responseHasAudio(info)) return info;
    }

    const fallback = await requestPlayerInfo(videoId, 'ios', signal);
    if (gen !== generation) return null;
    return fallback || info;
  } catch (err) {
    if (err?.name !== 'AbortError') logWarn('custom player fallback failed:', err);
    return null;
  } finally {
    if (activeFetchController === controller) activeFetchController = null;
  }
}

// ---------------------------------------------------------------------------
// Audio track / format selection
// ---------------------------------------------------------------------------

function streamTrackInfo(stream) {
  const track = stream?.audioTrack || {};
  return {
    id: track.id || track.audioTrackId || track.trackId || null,
    name: track.displayName || track.name || track.label || null,
    isDefault: track.audioIsDefault === true || track.isDefault === true || track.default === true,
  };
}

function getPlayerAudioTrack() {
  try {
    const player = document.getElementById('movie_player')?.wrappedJSObject;
    if (!player) return { id: null, name: null };

    for (const method of ['getAudioTrack', 'getCurrentAudioTrack']) {
      if (typeof player[method] !== 'function') continue;
      const track = player[method]();
      if (!track) continue;
      if (typeof track === 'string') return { id: track, name: null };
      const id = track.id || track.audioTrackId || track.trackId || null;
      const name = track.displayName || track.name || track.label || null;
      if (id || name) return { id, name };
    }

    if (typeof player.getAvailableAudioTracks === 'function') {
      const tracks = player.getAvailableAudioTracks();
      if (Array.isArray(tracks)) {
        const active = tracks.find((track) => track && (track.selected || track.isSelected || track.active));
        if (active) {
          return {
            id: active.id || active.audioTrackId || active.trackId || null,
            name: active.displayName || active.name || active.label || null,
          };
        }
      }
    }
  } catch (err) { /* player API may not be available yet */ }
  return { id: null, name: null };
}

function collectAudioGroups(response) {
  const streaming = response?.streamingData;
  if (!streaming) return [];

  const formats = [].concat(streaming.adaptiveFormats || [], streaming.formats || []);
  const audioFormats = formats.filter((format) =>
    typeof format.mimeType === 'string' &&
    format.mimeType.startsWith('audio/') &&
    (format.url || format.signatureCipher)
  );
  if (!audioFormats.length) return [];

  const selectedTrack = getPlayerAudioTrack();
  const itagRank = (itag) => {
    const idx = AUDIO_ITAG_PRIORITY.indexOf(Number(itag));
    return idx < 0 ? AUDIO_ITAG_PRIORITY.length : idx;
  };

  const deduped = new Map();
  for (const format of audioFormats) {
    const track = streamTrackInfo(format);
    const trackKey = track.id || track.name || '__single__';
    const itag = Number(format.itag);
    const key = `${trackKey}|${itag}`;
    const existing = deduped.get(key);
    if (!existing || (!existing.stream.url && format.url)) {
      deduped.set(key, { stream: format, itag, track, trackKey });
    }
  }

  const grouped = new Map();
  for (const item of deduped.values()) {
    if (!grouped.has(item.trackKey)) {
      grouped.set(item.trackKey, { trackKey: item.trackKey, track: item.track, items: [] });
    }
    grouped.get(item.trackKey).items.push(item);
  }

  const trackRank = (group) => {
    if (selectedTrack.id && group.track.id === selectedTrack.id) return 0;
    if (selectedTrack.name && group.track.name === selectedTrack.name) return 1;
    if (group.track.isDefault) return 2;
    if (group.trackKey === '__single__') return 3;
    return 4;
  };

  const groups = Array.from(grouped.values());
  groups.sort((a, b) => trackRank(a) - trackRank(b));
  for (const group of groups) {
    group.items.sort((a, b) => {
      const rankDiff = itagRank(a.itag) - itagRank(b.itag);
      if (rankDiff !== 0) return rankDiff;
      const bitrateA = Number(a.stream.bitrate) || Number.MAX_SAFE_INTEGER;
      const bitrateB = Number(b.stream.bitrate) || Number.MAX_SAFE_INTEGER;
      return bitrateA - bitrateB;
    });
  }
  return groups;
}

// ---------------------------------------------------------------------------
// Cipher fallback (only used when a selected audio format has no direct URL)
// ---------------------------------------------------------------------------

function parseBaseJs(text) {
  const timestampMatch = text.match(/signatureTimestamp\s*:\s*(\d+)/);
  const findAlias = (regex) => {
    const match = text.match(regex);
    return match ? match[1] : null;
  };

  const reverseAlias = findAlias(/([A-Za-z0-9_$]+)\s*:\s*function\([A-Za-z0-9_$]+\)\s*\{\s*[A-Za-z0-9_$]+\.reverse\(\)\s*\}/);
  const spliceAlias = findAlias(/([A-Za-z0-9_$]+)\s*:\s*function\([^)]*\)\s*\{\s*[A-Za-z0-9_$]+\.splice\(/);
  const swapAlias = findAlias(/([A-Za-z0-9_$]+)\s*:\s*function\([^)]*\)\s*\{\s*var\s+[A-Za-z0-9_$]+\s*=\s*[A-Za-z0-9_$]+\[0\];/);
  if (!reverseAlias || !spliceAlias || !swapAlias) return null;

  const aliases = [reverseAlias, spliceAlias, swapAlias];
  let body = null;
  let fallbackBody = null;
  const splitRegex = /\.split\(["']{2}\)/g;
  let match;
  while ((match = splitRegex.exec(text)) !== null) {
    const afterSplit = match.index + match[0].length;
    const returnIndex = text.indexOf('return', afterSplit);
    const candidate = text.slice(afterSplit, returnIndex > 0 && returnIndex - afterSplit < 900 ? returnIndex : afterSplit + 600);
    if (!fallbackBody) fallbackBody = candidate;
    if (aliases.some((alias) => candidate.includes(`.${alias}(`))) {
      body = candidate;
      break;
    }
  }
  if (!body) body = fallbackBody;
  if (!body) return null;

  const ops = [];
  const callRegex = /([A-Za-z0-9_$]+)\.([A-Za-z0-9_$]+)\(([^)]*)\)/g;
  let call;
  while ((call = callRegex.exec(body)) !== null) {
    const args = call[3].split(',').map((part) => part.trim());
    ops.push({ name: call[2], arg: args.length > 1 ? args[1] : '' });
  }
  if (!ops.length) return null;

  return {
    timestamp: timestampMatch ? timestampMatch[1] : null,
    aliases: { reverse: reverseAlias, splice: spliceAlias, swap: swapAlias },
    ops,
  };
}

async function getBaseJsInfo() {
  if (baseJsInfo) return baseJsInfo;
  if (baseJsPromise) return baseJsPromise;

  const pending = (async () => {
    const deadline = Date.now() + 5000;
    while (!document.getElementById('movie_player') && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const player = document.getElementById('movie_player');
    if (!player) return null;

    const versionPath = player.getAttribute('data-version');
    if (!versionPath) return null;

    try {
      const response = await fetch(playerOrigin() + versionPath);
      if (!response.ok) return null;
      const text = await response.text();
      const parsed = parseBaseJs(text);
      if (!parsed) {
        logWarn('could not parse cipher routines from base.js');
        return null;
      }
      baseJsInfo = parsed;
      return parsed;
    } catch (err) {
      logWarn('base.js fetch failed:', err);
      return null;
    }
  })();

  baseJsPromise = pending.then((parsed) => {
    if (!parsed) baseJsPromise = null;
    return parsed;
  });
  return baseJsPromise;
}

async function decipherCipherText(cipherText) {
  let params;
  try {
    params = new URLSearchParams(cipherText);
  } catch (err) {
    return null;
  }
  const signature = params.get('s');
  const sigParam = params.get('sp') || 'sig';
  const baseUrl = params.get('url');
  if (!signature || !baseUrl) return null;

  const info = await getBaseJsInfo();
  if (!info) return null;

  const chars = signature.split('');
  for (const op of info.ops) {
    if (op.name === info.aliases.splice) {
      chars.splice(0, Number(op.arg) || 0);
    } else if (op.name === info.aliases.reverse) {
      chars.reverse();
    } else if (op.name === info.aliases.swap) {
      const index = ((Number(op.arg) || 0) % chars.length + chars.length) % chars.length;
      const first = chars[0];
      chars[0] = chars[index];
      chars[index] = first;
    } else {
      logWarn('unknown cipher operation:', op.name);
      return null;
    }
  }

  return `${baseUrl}&${sigParam}=${encodeURIComponent(chars.join(''))}`;
}

// ---------------------------------------------------------------------------
// Audio resolution
// ---------------------------------------------------------------------------

function failResolution(videoId, reason, fatal) {
  resolvingVideoId = null;
  failedVideoId = videoId;
  failedReason = fatal ? 'fatal' : reason;
  logWarn('audio resolution failed:', videoId, reason);
  if (fatal) {
    // Release video blocking and reload normal playback. This also recovers
    // from a player error if the page tried to fetch video before we knew
    // whether a usable audio stream existed.
    fallbackToVideoPlayback(videoId, reason);
    return;
  }
  reportActivity(false);
  resumeIfWePaused(videoId);
}

function estimateVideoBitrate(response) {
  const streaming = response?.streamingData;
  if (!streaming) return 0;
  const formats = [].concat(streaming.adaptiveFormats || [], streaming.formats || []);
  const candidates = [];
  for (const format of formats) {
    if (typeof format.mimeType !== 'string' || !format.mimeType.startsWith('video/')) continue;
    let bps = Number(format.bitrate) || 0;
    if (!(bps > 0)) {
      const length = Number(format.contentLength);
      const durationMs = Number(format.approxDurationMs);
      if (length > 0 && durationMs > 0) bps = (length * 8) / (durationMs / 1000);
    }
    if (!(bps > 0)) continue;
    candidates.push({ bps, height: Number(format.height) || 0 });
  }
  if (!candidates.length) return 0;

  // Prefer a typical up-to-1080p stream and use the most efficient codec at
  // that resolution so the estimate stays conservative.
  const capped = candidates.filter((item) => item.height > 0 && item.height <= 1080);
  const pool = capped.length ? capped : candidates;
  let best = null;
  for (const item of pool) {
    if (!best || item.height > best.height || (item.height === best.height && item.bps < best.bps)) {
      best = item;
    }
  }
  return best ? best.bps : 0;
}

async function resolveAudioSource(videoId) {
  if (!videoId) return false;
  const gen = ++generation;
  resolvingVideoId = videoId;
  if (activeFetchController) {
    try { activeFetchController.abort(); } catch (err) { /* ignore */ }
    activeFetchController = null;
  }

  let response = await awaitPageResponse(videoId, gen, PAGE_RESPONSE_WAIT_MS);
  if (gen !== generation) return false;

  let origin = response ? 'page' : 'none';
  let groups = response ? collectAudioGroups(response) : [];
  if (response) {
    const pageVisitor = response.responseContext?.visitorData;
    if (pageVisitor && pageVisitor !== visitorData) {
      visitorData = pageVisitor;
      logInfo('seeded VISITOR_DATA from page response');
    }
  }

  if (!response || !groups.length) {
    logInfo('page response has no usable audio; trying custom player fallback');
    const custom = await fetchCustomPlayerInfo(videoId, gen);
    if (gen !== generation) return false;
    const customGroups = custom ? collectAudioGroups(custom) : [];
    if (custom && customGroups.length) {
      response = custom;
      groups = customGroups;
      origin = 'custom';
    } else if (!response) {
      response = custom;
    }
  }

  if (gen !== generation) return false;
  if (!response || !response.streamingData) {
    failResolution(videoId, 'unavailable', false);
    return false;
  }

  const responseVideoId = response.videoDetails?.videoId;
  if (responseVideoId && responseVideoId !== videoId) {
    failResolution(videoId, 'video-mismatch', true);
    return false;
  }
  if (!groups.length) {
    failResolution(videoId, 'no-audio-formats', true);
    return false;
  }

  logInfo(`using ${origin} response; audio tracks:`, groups.map((group) => ({
    track: group.track.name || group.trackKey,
    default: group.track.isDefault,
    itags: group.items.map((item) => item.itag),
  })));

  let chosen = null;
  let audioUrl = null;
  for (const group of groups) {
    const direct = group.items.filter((item) => item.stream.url);
    const pick = direct.find((item) => !urlHasN(item.stream.url)) || direct[0];
    if (pick) {
      chosen = {
        itag: pick.itag,
        bitrate: Number(pick.stream.bitrate) || null,
        track: group.track,
        trackKey: group.trackKey,
      };
      audioUrl = pick.stream.url;
      break;
    }

    for (const item of group.items) {
      if (!item.stream.signatureCipher) continue;
      const decoded = await decipherCipherText(item.stream.signatureCipher);
      if (gen !== generation) return false;
      if (decoded) {
        chosen = {
          itag: item.itag,
          bitrate: Number(item.stream.bitrate) || null,
          track: group.track,
          trackKey: group.trackKey,
        };
        audioUrl = decoded;
        break;
      }
    }
    if (audioUrl) break;
  }

  if (!audioUrl) {
    failResolution(videoId, 'could-not-build-url', true);
    return false;
  }
  if (gen !== generation) return false;

  const playerTrack = getPlayerAudioTrack();
  const trackLabel = chosen.track?.name || chosen.track?.id || chosen.trackKey;
  audioState = {
    videoId,
    url: audioUrl,
    itag: chosen.itag,
    bitrate: chosen.bitrate,
    videoBitrate: estimateVideoBitrate(response),
    trackId: chosen.track?.id || null,
    trackName: chosen.track?.name || null,
    playerTrackId: playerTrack.id || null,
    playerTrackName: playerTrack.name || null,
    resolvedAt: Date.now(),
  };
  resolvingVideoId = null;
  logInfo(`audio source ready: itag=${chosen.itag} bitrate=${chosen.bitrate || '?'} videoBitrate=${audioState.videoBitrate || '?'} track=${trackLabel} via=${origin}${urlHasN(audioUrl) ? ' (n-throttled)' : ''}`);

  if (audioOnly && getCurrentVideoId() === videoId) {
    if (recovery.videoId === videoId && recovery.resumePlayback) {
      pausedByUsFor = videoId;
      recovery.resumePlayback = false;
    }
    applyAudioSource(videoId);
  }
  return true;
}

// ---------------------------------------------------------------------------
// Playback source switching
// ---------------------------------------------------------------------------

function cancelGestureWait() {
  if (gestureWaitCleanup) {
    const cleanup = gestureWaitCleanup;
    gestureWaitCleanup = null;
    cleanup();
  }
}

function waitForGestureToResume(video) {
  if (!audioOnly || !video || video.dataset.yaoGestureWait === '1') return;
  cancelGestureWait();
  video.dataset.yaoGestureWait = '1';

  const resumeAfterGesture = () => {
    setTimeout(() => {
      if (!audioOnly || !video.isConnected || !video.paused) return;
      if (Date.now() - lastUserPauseAt < 800) return;
      resumePlayback(video);
    }, 180);
  };

  const onPointer = (event) => {
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return;
    const playTarget = target.closest('.ytp-play-button, .ytp-large-play-button, .ytp-cued-thumbnail-overlay, video.html5-main-video, video');
    if (!playTarget) return;
    cleanup();
    resumeAfterGesture();
  };
  const onKey = (event) => {
    if (event.key !== ' ' && event.key !== 'k' && event.key !== 'K') return;
    cleanup();
    resumeAfterGesture();
  };
  const cleanup = () => {
    document.removeEventListener('pointerdown', onPointer, true);
    document.removeEventListener('keydown', onKey, true);
    delete video.dataset.yaoGestureWait;
    if (gestureWaitCleanup === cleanup) gestureWaitCleanup = null;
  };
  gestureWaitCleanup = cleanup;
  document.addEventListener('pointerdown', onPointer, true);
  document.addEventListener('keydown', onKey, true);
}

function resumePlayback(video) {
  if (!video) return;
  const wasMuted = video.muted;
  const attempt = video.play();
  if (!attempt || typeof attempt.catch !== 'function') return;

  attempt.catch((err) => {
    if (err?.name !== 'NotAllowedError') {
      logWarn('audio playback failed:', err);
      return;
    }
    if (wasMuted) {
      logInfo('playback blocked while muted; waiting for user gesture');
      waitForGestureToResume(video);
      return;
    }
    logInfo('audible autoplay blocked; retrying muted');
    video.muted = true;
    video.play().then(() => {
      logInfo('muted playback started; restoring sound');
      video.muted = false;
      const retry = video.play();
      if (retry && typeof retry.catch === 'function') retry.catch(() => {});
      setTimeout(() => {
        if (!audioOnly || !video.paused) return;
        if (Date.now() - lastUserPauseAt < 1000) return;
        logInfo('playback paused after unmuting; waiting for user gesture');
        waitForGestureToResume(video);
      }, 150);
    }).catch((mutedErr) => {
      logWarn('muted playback blocked:', mutedErr);
      video.muted = wasMuted;
      if (audioOnly && Date.now() - lastUserPauseAt >= 1000) waitForGestureToResume(video);
    });
  });
}

function applyAudioSource(videoId) {
  const video = getMediaElement();
  if (!video || audioState.videoId !== videoId || !audioState.url) return;
  reportActivity(true);

  if (videoUsesAudioSource(video)) {
    pausedByUsFor = null;
    if (video.paused && audioOnly) resumePlayback(video);
    return;
  }

  const resumeAt = Number.isFinite(video.currentTime) ? video.currentTime : 0;
  const shouldPlay = !video.paused || pausedByUsFor === videoId;
  video.pause();
  pausedByUsFor = null;
  logInfo(`switching ${videoId} to audio-only (itag ${audioState.itag}, resume=${resumeAt}s, wasPlaying=${shouldPlay})`);

  video.addEventListener('loadedmetadata', () => {
    if (audioState.videoId !== videoId) return;
    if (resumeAt > 0) {
      try { video.currentTime = resumeAt; } catch (err) { /* ignore */ }
    }
  }, { once: true });

  resetSavedTracking();
  video.dataset.yaoAudioUrl = audioState.url;
  video.src = audioState.url;
  video.load();

  if (audioOnly && getCurrentVideoId() === videoId && shouldPlay) {
    resumePlayback(video);
  } else {
    logInfo('audio source loaded; waiting for play');
  }
}

function pauseForSwitch(videoId) {
  const video = getMediaElement();
  if (!video) return;
  if (videoUsesAudioSource(video)) return;
  if (!video.paused) {
    try {
      video.pause();
      pausedByUsFor = videoId;
      logInfo('paused video while resolving audio-only source for', videoId);
    } catch (err) { /* ignore */ }
  }
}

function resumeIfWePaused(videoId) {
  if (pausedByUsFor !== videoId) return;
  pausedByUsFor = null;
  const video = getMediaElement();
  if (video && video.paused) {
    logInfo('resuming normal video after audio resolution failure');
    resumePlayback(video);
  }
}

function cancelPendingAudioWork() {
  cancelGestureWait();
  qualityMenuToken++;
  generation++;
  resolvingVideoId = null;
  if (activeFetchController) {
    try { activeFetchController.abort(); } catch (err) { /* ignore */ }
    activeFetchController = null;
  }
  clearRecoveryTimer();
  recovery.inFlight = false;
  recovery.resumePlayback = false;
  clearStallTimer();
  pausedByUsFor = null;
}

function startAudioFlow(videoId, force = false) {
  if (!audioOnly || !videoId) return;
  if (!hasPlayerContext()) return;
  if (failedVideoId === videoId && !force) return;
  if (audioState.videoId === videoId && audioState.url) {
    applyAudioSource(videoId);
    return;
  }
  if (resolvingVideoId === videoId) return;
  pauseForSwitch(videoId);
  resolveAudioSource(videoId);
}

// ---------------------------------------------------------------------------
// Recovery and fallback to normal video playback
// ---------------------------------------------------------------------------

function reloadVideoInPlayer(videoId, startSeconds, wasPaused) {
  if (!videoId) return false;
  try {
    const player = document.getElementById('movie_player')?.wrappedJSObject;
    if (!player) return false;
    const hasLoad = typeof player.loadVideoById === 'function';
    const hasCue = typeof player.cueVideoById === 'function';
    if (!hasLoad && !hasCue) return false;

    const time = Number.isFinite(startSeconds) ? startSeconds : 0;
    logInfo('reloading video through player API:', { videoId, time, wasPaused, hasLoad, hasCue });

    const video = getMediaElement();
    if (video) {
      try {
        video.pause();
        delete video.dataset.yaoAudioUrl;
        video.removeAttribute('src');
        video.load();
      } catch (err) { /* ignore */ }
    }
    try {
      if (typeof player.stopVideo === 'function') player.stopVideo();
    } catch (err) { /* ignore */ }

    if (wasPaused && hasCue) {
      player.cueVideoById(videoId, time);
    } else if (hasLoad) {
      player.loadVideoById(videoId, time);
    } else {
      player.cueVideoById(videoId, time);
      if (typeof player.playVideo === 'function') player.playVideo();
    }
    return true;
  } catch (err) {
    logWarn('player API reload failed:', err);
    return false;
  }
}

function qualityMenuFallback(videoId, startSeconds, wasPaused) {
  const token = ++qualityMenuToken;
  const isCurrent = () =>
    token === qualityMenuToken &&
    videoId === getCurrentVideoId() &&
    (!audioOnly || failedVideoId === videoId);
  const settingsButton = document.querySelector('.ytp-settings-button');
  if (!settingsButton) {
    logWarn('quality menu fallback unavailable: settings button missing');
    return false;
  }
  settingsButton.click();

  const qualityLabel = /\bquality\b|qualit[ée]|calidad|qualit[àa]|qualidade|画质|畫質|品質|화질|качество|جودة|गुणवत्ता|কোয়ালিটি|คุณภาพ|chất lượng/i;
  let openedQuality = false;

  setTimeout(() => {
    if (!isCurrent()) return;
    const menu = document.querySelector('.ytp-panel-menu');
    const items = menu ? Array.from(menu.querySelectorAll('.ytp-menuitem')) : [];
    const item = items.find((entry) => {
      const label = ((entry.querySelector('.ytp-menuitem-label')?.textContent) || entry.textContent || '').trim();
      return qualityLabel.test(label);
    });
    if (!item) {
      logWarn('quality menu fallback aborted: quality menu item not found');
      return;
    }
    openedQuality = true;
    item.click();
  }, 200);

  setTimeout(() => {
    if (!openedQuality || !isCurrent()) return;
    const menu = document.querySelector('.ytp-panel-menu');
    const items = menu ? Array.from(menu.querySelectorAll('.ytp-menuitem')) : [];
    if (!items.length) return;
    const last = items[items.length - 1];
    const checked = last.getAttribute('aria-checked') === 'true' || last.ariaChecked === true;
    if (checked && items.length >= 2) items[items.length - 2].click();
    else last.click();
  }, 400);

  setTimeout(() => {
    if (!isCurrent()) return;
    const video = getMediaElement();
    if (!video) return;
    if (wasPaused) {
      try { video.pause(); } catch (err) { /* ignore */ }
    } else {
      resumePlayback(video);
    }
  }, 600);

  setTimeout(() => {
    if (!isCurrent()) return;
    const video = getMediaElement();
    if (!video) return;
    const src = video.currentSrc || video.getAttribute('src') || video.src || '';
    const audioUrl = audioState.url || video.dataset.yaoAudioUrl || '';
    if (!src || (audioUrl && src === audioUrl)) {
      logInfo('quality menu did not restore video; retrying player reload');
      reloadVideoInPlayer(videoId, startSeconds, wasPaused);
    }
  }, 1400);

  return true;
}

function restoreVideoPlayback() {
  resetSavedTracking();
  const releaseBlocking = reportActivity(false);
  const video = getMediaElement();
  const videoId = getCurrentVideoId();
  const time = video && Number.isFinite(video.currentTime) ? video.currentTime : 0;
  const wasPausedByExtension = pausedByUsFor === videoId;
  const wasPaused = !video || (video.paused && !wasPausedByExtension);

  cancelPendingAudioWork();
  audioState = emptyAudioState(videoId);
  recovery = emptyRecovery(videoId);
  failedVideoId = null;
  failedReason = null;
  fallbackNoticeId = null;
  syncButtons();
  if (!video) return;

  Promise.resolve(releaseBlocking).finally(() => {
    if (audioOnly || !videoId || videoId !== getCurrentVideoId()) return;
    const currentVideo = getMediaElement();
    if (currentVideo) currentVideo.pause();

    if (reloadVideoInPlayer(videoId, time, wasPaused)) {
      setTimeout(() => {
        if (audioOnly || !videoId || videoId !== getCurrentVideoId()) return;
        const current = getMediaElement();
        const src = current ? (current.currentSrc || current.getAttribute('src') || current.src || '') : '';
        const looksLikeMSE = src.startsWith('blob:');
        const playing = current && !current.paused;
        logInfo('post-reload video state:', { srcPrefix: src.slice(0, 40), paused: current?.paused, readyState: current?.readyState, looksLikeMSE });
        if (!looksLikeMSE || (!wasPaused && !playing)) {
          logInfo('player reload did not restore video; trying quality menu');
          qualityMenuFallback(videoId, time, wasPaused);
        }
      }, 1500);
      return;
    }
    qualityMenuFallback(videoId, time, wasPaused);
  });
}

function fallbackToVideoPlayback(videoId, reason) {
  const releaseBlocking = reportActivity(false);
  if (videoId !== getCurrentVideoId()) return;
  logWarn(`audio-only unavailable for ${videoId} (${reason}); reverting to normal video`);
  failedVideoId = videoId;
  failedReason = 'fatal';
  fallbackNoticeId = videoId;
  resolvingVideoId = null;
  clearStallTimer();
  clearRecoveryTimer();
  recovery.inFlight = false;
  recovery.resumePlayback = false;
  audioState = emptyAudioState(videoId);
  syncButtons();
  showToast('Audio-only is unavailable for this video. Playing normal video.');

  const video = getMediaElement();
  const time = video && Number.isFinite(video.currentTime) ? video.currentTime : 0;
  const wasPausedByExtension = pausedByUsFor === videoId;
  const wasPaused = !video || (video.paused && !wasPausedByExtension);
  const usedAudioSource = videoUsesAudioSource(video);
  const hadNormalSource = !!(video && !usedAudioSource && !video.error &&
    (video.currentSrc || video.getAttribute('src') || video.src));
  pausedByUsFor = null;
  Promise.resolve(releaseBlocking).finally(() => {
    if (videoId !== getCurrentVideoId()) return;
    const current = getMediaElement();
    const errorVisible = Array.from(document.querySelectorAll('.ytp-error, #player-error-message-container'))
      .some((element) => element.getClientRects().length > 0);
    if (hadNormalSource && current && !current.error && !errorVisible) {
      logInfo('resuming existing normal video after audio-only failure');
      if (!wasPaused) resumePlayback(current);
      return;
    }
    if (!reloadVideoInPlayer(videoId, time, wasPaused)) {
      qualityMenuFallback(videoId, time, wasPaused);
    }
  });
}

function recoverAudioSource(videoId, reason) {
  if (!audioOnly || !videoId || videoId !== getCurrentVideoId()) return;
  if (recovery.videoId !== videoId) recovery = emptyRecovery(videoId);
  if (recovery.inFlight || recovery.timerId) return;
  if (recovery.attempts >= RECOVERY_MAX_ATTEMPTS) {
    fallbackToVideoPlayback(videoId, reason);
    return;
  }

  const wait = recovery.lastAttemptAt
    ? recovery.lastAttemptAt + RECOVERY_COOLDOWN_MS - Date.now()
    : 0;
  if (wait > 0) {
    recovery.timerId = setTimeout(() => {
      recovery.timerId = null;
      recoverAudioSource(videoId, reason);
    }, wait + 50);
    return;
  }

  const video = getMediaElement();
  recovery.resumePlayback = recovery.resumePlayback || !!(video && !video.paused);
  if (video) {
    try { video.pause(); } catch (err) { /* ignore */ }
  }
  recovery.attempts++;
  recovery.lastAttemptAt = Date.now();
  recovery.inFlight = true;
  failedVideoId = null;
  failedReason = null;
  resolvingVideoId = null;
  clearStallTimer();
  logWarn(`recovering audio source for ${videoId} (${reason}), attempt ${recovery.attempts}/${RECOVERY_MAX_ATTEMPTS}`);
  reportActivity(true);

  resolveAudioSource(videoId).then((ok) => {
    if (recovery.videoId !== videoId) return;
    recovery.inFlight = false;
    if (ok) {
      recovery.attempts = 0;
      recovery.lastAttemptAt = 0;
      recovery.resumePlayback = false;
      logInfo('audio recovery succeeded for', videoId);
      return;
    }
    if (recovery.attempts >= RECOVERY_MAX_ATTEMPTS) {
      fallbackToVideoPlayback(videoId, 'recovery-failed');
    } else {
      recovery.timerId = setTimeout(() => {
        recovery.timerId = null;
        recoverAudioSource(videoId, 'retry-after-failure');
      }, RECOVERY_COOLDOWN_MS);
    }
  }).catch((err) => {
    recovery.inFlight = false;
    logWarn('audio recovery error:', err);
  });
}

function handleMediaIssue(kind) {
  if (!audioOnly) return;
  const videoId = getCurrentVideoId();
  const video = getMediaElement();
  if (!videoId || !video || !audioState.url || audioState.videoId !== videoId) return;
  if (!videoUsesAudioSource(video)) return;

  if (kind === 'error') {
    clearStallTimer();
    recoverAudioSource(videoId, `media-error-${video.error?.code || 'unknown'}`);
    return;
  }
  if (kind === 'stalled') {
    if (stallTimer) return;
    logInfo('audio stream stalled; checking shortly');
    stallTimer = setTimeout(() => {
      stallTimer = null;
      if (!audioOnly) return;
      const current = getMediaElement();
      const currentId = getCurrentVideoId();
      if (!current || !currentId || currentId !== videoId) return;
      if (!current || current.paused || current.readyState >= 3) return;
      recoverAudioSource(videoId, 'stalled');
    }, STALL_RECOVERY_MS);
    return;
  }
  if (kind === 'progress' || kind === 'playing') {
    clearStallTimer();
  }
}

// ---------------------------------------------------------------------------
// Video/playback event handling
// ---------------------------------------------------------------------------

function resetVideoContext(videoId) {
  // Stop blocking video for the previous video while the new one is resolved.
  // Otherwise a new video with no usable audio stream can have its video
  // requests cancelled, leaving YouTube in its player-error state.
  reportActivity(false);
  resetSavedTracking();
  cancelGestureWait();
  qualityMenuToken++;
  generation++;
  resolvingVideoId = null;
  failedVideoId = null;
  failedReason = null;
  fallbackNoticeId = null;
  pausedByUsFor = null;
  if (activeFetchController) {
    try { activeFetchController.abort(); } catch (err) { /* ignore */ }
    activeFetchController = null;
  }
  clearRecoveryTimer();
  clearStallTimer();
  recovery = emptyRecovery(videoId);
  audioState = emptyAudioState(videoId);
  syncButtons();
}

function checkForAudioTrackChange(videoId) {
  if (audioState.videoId !== videoId || !audioState.url) return false;
  const currentTrack = getPlayerAudioTrack();
  const oldId = audioState.playerTrackId;
  const oldName = audioState.playerTrackName;

  if (!oldId && !oldName) {
    if (currentTrack.id) audioState.playerTrackId = currentTrack.id;
    if (currentTrack.name) audioState.playerTrackName = currentTrack.name;
    return false;
  }

  const changed = (oldId && currentTrack.id && currentTrack.id !== oldId) ||
    (!oldId && oldName && currentTrack.name && currentTrack.name !== oldName);
  if (!changed) return false;

  logInfo('selected audio track changed; re-resolving:', {
    from: oldId || oldName,
    to: currentTrack.id || currentTrack.name,
  });
  audioState = emptyAudioState(videoId);
  failedVideoId = null;
  failedReason = null;
  resolvingVideoId = null;
  return true;
}

function onMediaActivity(event) {
  if (event && event.target && event.target.tagName === 'VIDEO' && event.target !== getMediaElement()) return;
  const videoId = getCurrentVideoId();
  if (!videoId) return;

  if (lastVideoId !== videoId) {
    lastVideoId = videoId;
    resetVideoContext(videoId);
    logInfo('video detected:', videoId);
  }

  if (!audioOnly) return;
  if (failedVideoId === videoId) {
    if (failedReason === 'unavailable' && pageResponseFor(videoId)) {
      failedVideoId = null;
      failedReason = null;
    } else {
      return;
    }
  }

  if (checkForAudioTrackChange(videoId)) {
    // Re-resolve below for the newly selected track.
  }

  const video = getMediaElement();
  if (audioState.videoId === videoId && audioState.url && video && videoUsesAudioSource(video)) {
    return;
  }
  startAudioFlow(videoId);
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

document.addEventListener('timeupdate', (event) => {
  if (event.target && event.target.tagName === 'VIDEO') recordPlaybackSavings(event.target);
}, true);
document.addEventListener('play', onMediaActivity, true);
document.addEventListener('playing', onMediaActivity, true);
document.addEventListener('error', (event) => {
  if (event.target === getMediaElement()) handleMediaIssue('error');
}, true);
document.addEventListener('stalled', (event) => {
  if (event.target === getMediaElement()) handleMediaIssue('stalled');
}, true);
document.addEventListener('playing', (event) => {
  if (event.target === getMediaElement()) handleMediaIssue('playing');
}, true);
document.addEventListener('progress', (event) => {
  if (event.target === getMediaElement()) handleMediaIssue('progress');
}, true);

function installVisibilityOverride() {
  const hiddenGetter = () => false;
  const stateGetter = () => 'visible';

  try {
    document.addEventListener('visibilitychange', (event) => event.stopImmediatePropagation(), true);
  } catch (err) { /* ignore */ }

  const defineOn = (proto, win) => {
    if (!proto) return;
    try {
      const hidden = win && typeof exportFunction === 'function'
        ? exportFunction(hiddenGetter, win)
        : hiddenGetter;
      const state = win && typeof exportFunction === 'function'
        ? exportFunction(stateGetter, win)
        : stateGetter;
      Object.defineProperty(proto, 'hidden', {
        get: hidden,
        enumerable: true,
        configurable: true,
      });
      Object.defineProperty(proto, 'visibilityState', {
        get: state,
        enumerable: true,
        configurable: true,
      });
    } catch (err) { /* ignore */ }
  };

  // Content-script realm (harmless) and the actual page realm so YouTube
  // itself observes visible/visibleState while the tab is hidden.
  try { defineOn(Document.prototype, null); } catch (err) { /* ignore */ }
  try {
    const pageWindow = window.wrappedJSObject;
    if (pageWindow && pageWindow.Document) {
      defineOn(pageWindow.Document.prototype, pageWindow);
    }
  } catch (err) { /* ignore */ }
}

function installDialogAutoDismiss() {
  const rules = [
    {
      selector: '#confirm-button',
      container: 'yt-confirm-dialog-renderer, ytd-confirm-dialog-renderer, tp-yt-paper-dialog',
    },
    {
      selector: '#player-error-message-container button',
      container: '#player-error-message-container',
    },
    {
      selector: '.dialog-flex-button',
      container: 'yt-confirm-dialog-renderer, ytd-confirm-dialog-renderer, tp-yt-paper-dialog, .dialog-container',
    },
    {
      selector: '.notification-action-response-text',
      container: 'yt-notification-action-renderer, ytd-notification-action-renderer, tp-yt-paper-toast, .notification-container',
    },
  ];
  const lastClicks = new Map();
  let scanTimer = null;

  const scan = () => {
    scanTimer = null;
    const now = Date.now();
    for (const rule of rules) {
      const element = document.querySelector(rule.selector);
      if (!element || element.disabled || element.getAttribute('aria-disabled') === 'true') continue;
      if (!element.closest(rule.container)) continue;
      if (!element.getClientRects().length) continue;
      if (now - (lastClicks.get(rule.selector) || 0) < 4000) continue;
      lastClicks.set(rule.selector, now);
      try {
        element.click();
        logInfo('auto-dismissed dialog:', rule.selector);
      } catch (err) { /* ignore */ }
    }
  };

  const scheduleScan = () => {
    if (scanTimer) return;
    scanTimer = setTimeout(scan, 250);
  };

  const startObserving = () => {
    if (!document.body) return;
    scan();
    const observer = new MutationObserver(scheduleScan);
    observer.observe(document.body, { childList: true, subtree: true });
  };

  if (document.body) startObserving();
  else document.addEventListener('DOMContentLoaded', startObserving, { once: true });
}

function handleNavigation() {
  ensureToggleButton();
  if (!audioOnly || !getCurrentVideoId() || !hasPlayerContext()) reportActivity(false);
  onMediaActivity();
}

document.addEventListener('DOMContentLoaded', () => {
  ensureToggleButton();
  onMediaActivity();
});
document.addEventListener('yt-navigate-finish', handleNavigation, true);
document.addEventListener('yt-page-data-updated', handleNavigation, true);
window.addEventListener('popstate', handleNavigation, true);
window.addEventListener('pagehide', () => reportActivity(false), true);

// Clear any stale per-frame blocking state left by a previous page load.
reportActivity(false);
installVisibilityOverride();
installDialogAutoDismiss();

document.addEventListener('yt-navigate-start', () => {
  reportActivity(false);
}, true);

loadStoredFlag().then(() => {
  ensureToggleButton();
  if (audioOnly) onMediaActivity();
});
