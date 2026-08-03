importScripts('browser-polyfill.min.js', 'twitter_video_downloader.js')

const OFFSCREEN_DOCUMENT_PATH = 'offscreen.html'

//service workers have no DOM, so GIF encoding runs in an offscreen document.
//only one may exist at a time, so creation is serialized through this promise.
let creatingOffscreenDocument = null

browser.runtime.onMessage.addListener(processRequest)

function processRequest(request) {
    switch (request.type) {
        case 'video':
            downloadMp4Video(request)
            break

        case 'image':
            downloadImage(request)
            break

        case 'gif':
            processGifVideo(request)
            break

        //results coming back from the offscreen document
        case 'gif-converted':
            downloadConvertedGif(request)
            break

        case 'gif-failed':
            console.warn('[twitter_video_assist_server.js] GIF conversion failed', request.message)
            finishGifConversion(request.pending)
    }
}

//called by processGifVideo in twitter_video_downloader.js
async function convertGif(url, readableFilename) {
    sendSpinnerStateMessage(false)

    try {
        await ensureOffscreenDocument()
        await browser.runtime.sendMessage({
            target: 'offscreen',
            type: 'convert-gif',
            url: url,
            readableFilename: readableFilename
        })
    } catch (e) {
        console.warn('[twitter_video_assist_server.js] could not start GIF conversion', e)
        sendSpinnerStateMessage(true)
    }
}

function downloadConvertedGif({ base64, filename, readableFilename, pending }) {
    browser.storage.sync.get({
        spcificPathName: false,
        readableName: false
    }).then((items) => {
        let downloadFilename = filename
        if (items.readableName) {
            downloadFilename = readableFilename
        }

        //blob URLs cannot be created in a service worker, so the encoded GIF is
        //handed over as base64 and downloaded as a data URL instead.
        return browser.downloads.download({
            url: 'data:image/gif;base64,' + base64,
            saveAs: items.spcificPathName,
            filename: downloadFilename + ".gif"
        })
    }).catch((e) => {
        console.warn('[twitter_video_assist_server.js] GIF download failed', e)
    }).then(() => {
        finishGifConversion(pending)
    })
}

function finishGifConversion(pending) {
    if (pending > 0) {
        return
    }

    sendSpinnerStateMessage(true)
    closeOffscreenDocument()
}

async function ensureOffscreenDocument() {
    if (await hasOffscreenDocument()) {
        return
    }

    if (creatingOffscreenDocument) {
        await creatingOffscreenDocument
        return
    }

    creatingOffscreenDocument = chrome.offscreen.createDocument({
        url: OFFSCREEN_DOCUMENT_PATH,
        reasons: ['WORKERS', 'BLOBS'],
        justification: 'Decode Twitter videos on a canvas and encode them as GIF in a web worker.'
    })

    try {
        await creatingOffscreenDocument
    } finally {
        creatingOffscreenDocument = null
    }
}

async function closeOffscreenDocument() {
    if (!await hasOffscreenDocument()) {
        return
    }

    try {
        await chrome.offscreen.closeDocument()
    } catch (e) {
        console.warn('[twitter_video_assist_server.js] could not close offscreen document', e)
    }
}

async function hasOffscreenDocument() {
    const contexts = await chrome.runtime.getContexts({
        contextTypes: ['OFFSCREEN_DOCUMENT'],
        documentUrls: [chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH)]
    })

    return contexts.length > 0
}

function sendSpinnerStateMessage(hide) {
    browser.tabs.query({
        currentWindow: true,
        url: ["*://*.twitter.com/*", "*://twitter.com/*", "*://*.x.com/*", "*://x.com/*"]
    }).then((tabs) => {
        for (var i in tabs) {
            browser.tabs.sendMessage(tabs[i].id, {
                hideSpinner: hide
            }).catch(() => {
                //tab has no content script listening, nothing to do
            })
        }
    })
}
