/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const DEFAULTS = {
  audioOnly: false,
  blockVideoRequests: true,
  debugLogs: false,
};

const inputs = {
  audioOnly: document.getElementById('audioOnly'),
  blockVideoRequests: document.getElementById('blockVideoRequests'),
  debugLogs: document.getElementById('debugLogs'),
};
const status = document.getElementById('status');

function showStatus(text) {
  status.textContent = text;
  clearTimeout(showStatus.timer);
  showStatus.timer = setTimeout(() => {
    status.textContent = '';
  }, 1500);
}

browser.storage.local.get(DEFAULTS).then((stored) => {
  for (const key of Object.keys(inputs)) {
    inputs[key].checked = key === 'blockVideoRequests'
      ? stored[key] !== false
      : stored[key] === true;
  }
}).catch((err) => {
  showStatus(`Could not load settings: ${err}`);
});

for (const [key, input] of Object.entries(inputs)) {
  input.addEventListener('change', () => {
    browser.storage.local.set({ [key]: input.checked }).then(() => {
      showStatus('Saved.');
    }).catch((err) => {
      showStatus(`Save failed: ${err}`);
    });
  });
}
