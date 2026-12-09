// Chrome only: the service worker has no DOM and can't create blob: URLs, so it
// forwards processing jobs here. Results go back to the background script.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.target !== 'processor') return false;
  globalThis.TMAProcessor.handle(message, (result) => {
    chrome.runtime.sendMessage({ cmd: 'processed', ...result });
  });
  sendResponse({ accepted: true });
  return false;
});
