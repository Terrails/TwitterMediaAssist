//the service worker has no DOM, so every step that needs one (decoding the mp4
//into canvas frames and encoding them as GIF in a worker) happens here instead.
let workerSpace = {}

const CAPTURE_INTERVAL = 33
const PLAY_SPEED_RATE = 2.0

chrome.runtime.onMessage.addListener(processRequest)

function processRequest(request) {
    if (request.target !== 'offscreen') {
        return
    }

    if (request.type === 'convert-gif') {
        convertGif(request.url, request.readableFilename)
    }
}

function convertGif(url, readableFilename) {
    var filename = url.substring(url.lastIndexOf('/') + 1).split(".")[0]
    var worker = createWorker(filename, readableFilename)
    var canvas = document.createElement('canvas')
    var context = canvas.getContext('2d')
    var video = document.createElement('video')

    video.src = url
    video.crossOrigin = "use-credentials"
    video.playbackRate = PLAY_SPEED_RATE
    video.preload = "auto"
    video.innerHTML = '<source src="' + video.src + '" type="video/mp4 preload="metadata" />'

    video.onerror = () => reportFailure(filename, 'could not load ' + url)
    video.oncanplaythrough = processVideo(canvas, context, video, worker)
}

function createWorker(filename, readableFilename) {
    workerSpace[filename] = new Worker('gif_converter.js')
    workerSpace[filename].onmessage = processWorkerData(filename, readableFilename)
    return workerSpace[filename]
}

function processWorkerData(filename, readableFilename) {
    return (event) => {
        disposeWorker(filename)

        //the encoder already hands back base64, which the service worker can
        //download directly as a data URL without needing a blob
        chrome.runtime.sendMessage({
            type: 'gif-converted',
            base64: event.data,
            filename: filename,
            readableFilename: readableFilename,
            pending: numberOfWorker()
        })
    }
}

function reportFailure(filename, message) {
    disposeWorker(filename)

    chrome.runtime.sendMessage({
        type: 'gif-failed',
        message: message,
        pending: numberOfWorker()
    })
}

function disposeWorker(filename) {
    if (!workerSpace[filename]) {
        return
    }

    workerSpace[filename].terminate()
    delete workerSpace[filename]
}

function processVideo(canvas, context, video, worker) {
    return () => {
        canvas.width = video.videoWidth
        canvas.height = video.videoHeight
        captureVideo(context, video, worker)
    }
}

async function captureVideo(context, video, worker) {
    worker.postMessage({
        delay: CAPTURE_INTERVAL * PLAY_SPEED_RATE,
        w: video.videoWidth,
        h: video.videoHeight
    })

    video.play()
    while (!video.ended) {
        draw(context, video, worker)
        await sleep(CAPTURE_INTERVAL)
    }

    worker.postMessage({})
}

function draw(context, video, worker) {
    context.drawImage(video, 0, 0, video.videoWidth, video.videoHeight)
    var imageData = context.getImageData(0, 0, video.videoWidth, video.videoHeight)
    worker.postMessage({
        frame: imageData
    })
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms))
}

function numberOfWorker() {
    return Object.keys(workerSpace).length
}
