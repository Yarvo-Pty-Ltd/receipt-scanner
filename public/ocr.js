// Text recognition, on the phone. No key, no account, no per-receipt cost, and the photo
// never leaves the device.
//
// Everything is served from this site rather than a CDN: it keeps the page's
// Content-Security-Policy tight, and it means the reader still works on a bad signal once
// the files are cached.
//
// First visit downloads about 13 MB (the WASM core and the English language data), which
// the browser then keeps in IndexedDB. Every visit after is instant.
import Tesseract from './assets/ocr/tesseract.esm.min.js';

const OCR = {
  workerPath: 'assets/ocr/worker.min.js',
  corePath: 'assets/ocr/',      // a directory: the library picks the SIMD build when the
  langPath: 'assets/ocr/',      // device supports it, and the plain one when it does not
  gzip: true,                   // eng.traineddata.gz is stored compressed
  // The worker loads from its own address rather than a blob, so the service worker sees what it fetches
  // and keeps the OCR core for reading with no signal.
  workerBlobURL: false,
};

// One worker for the life of the page. Starting it costs the download and a second or two
// of setup, so the second receipt of the day should not pay that again.
let starting = null;

function start(onProgress) {
  starting ??= Tesseract.createWorker('eng', 1, {
    ...OCR,
    logger: (m) => {
      if (!onProgress) return;
      // status is a machine string like "recognizing text"; the phrasing shown to the
      // crew is chosen here, not taken from the library.
      const said = m.status === 'loading language traineddata' || m.status === 'loading tesseract core'
        ? 'Getting the reader ready, once only'
        : m.status === 'initializing api' || m.status === 'initialized api'
          ? 'Getting the reader ready'
          : 'Reading the receipt';
      onProgress(said, typeof m.progress === 'number' ? m.progress : null);
    },
  }).catch((err) => {
    starting = null;   // a failed start must not poison every later attempt
    throw err;
  });
  return starting;
}

/* Reads one image and returns the raw text plus per-word confidence. Interpreting that
   into fields is parse.js, which is a pure function and is tested on its own. */
export async function readImage(dataUrl, onProgress) {
  const worker = await start(onProgress);
  const { data } = await worker.recognize(dataUrl, {}, { blocks: true, text: true });

  const words = (data.blocks ?? [])
    .flatMap((b) => b.paragraphs ?? [])
    .flatMap((p) => p.lines ?? [])
    .flatMap((l) => l.words ?? [])
    .map((w) => ({ text: w.text, confidence: w.confidence }));

  return { text: data.text ?? '', words, meanConfidence: data.confidence ?? null };
}

/* Kick the download off while the crew is still lining up the shot, so the first receipt
   of the day does not sit waiting on 13 MB. Failure here is silent on purpose: it is an
   optimisation, and readImage will surface any real problem. */
export function warmUp(onProgress) {
  start(onProgress).catch(() => { /* readImage reports it properly */ });
}
