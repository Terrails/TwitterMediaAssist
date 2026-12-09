const DEFAULT_SETTINGS = { gifFormat: 'mp4', includeQuoted: true, askWhereToSave: false, readableFilenames: true };

const status = document.getElementById('status');
let statusTimer;

async function save(change) {
  await chrome.storage.sync.set(change);
  status.textContent = 'Saved.';
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => { status.textContent = ''; }, 1000);
}

chrome.storage.sync.get(DEFAULT_SETTINGS).then((settings) => {
  for (const radio of document.querySelectorAll('input[name="gifFormat"]')) {
    radio.checked = radio.value === settings.gifFormat;
    radio.addEventListener('change', () => save({ gifFormat: radio.value }));
  }
  for (const id of ['includeQuoted', 'askWhereToSave', 'readableFilenames']) {
    const box = document.getElementById(id);
    box.checked = settings[id];
    box.addEventListener('change', () => save({ [id]: box.checked }));
  }
});
