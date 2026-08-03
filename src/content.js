
//the page level interceptor (inject.js) is registered as a MAIN world content
//script in the manifest, so nothing has to be appended to the page here

//receive messages from the injected script and send them to our listeners
window.addEventListener('message', (event) => {

  //making sure we're processing only our extension and tab events
  if (event.source !== window) return;
  if (event.data?.source === 'rectifying@gmail.com' && event.data.type === 'UPDATE_SESSION_DATA') {

    //pass the events further to the main code outside
    chrome.runtime.sendMessage({
      type: 'UPDATE_SESSION_DATA',
      data: event.data.data
    });
  }
});
