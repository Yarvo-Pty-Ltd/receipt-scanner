// Yarvo receipt scanner: scan, check, send. No framework and no build step, the same as
// the website. Six stages live in the page at once and only one is shown.
import { CATEGORIES, PAYMENTS, validateSubmission, checkGst, checkDate, docketCategory,
         validAbn, formatAbn, money, auDate } from './checks.js';
import { parseReceipt, parseQuality } from './parse.js';
import { enhance, looksReadable, TREATMENTS, textRuns, UPRIGHT_CONFIDENCE } from './enhance.js';
import { readImage, warmUp } from './ocr.js';
import { warp, usableQuad, startScan, cameraAvailable } from './scan.js';
import { fileReceipt, MAX_PAGES } from './file.js';
import { githubIO } from './github.js';
import { REPO, BRANCH } from './config.js';
import { openQueue, drain } from './queue.js';

const $ = (id) => document.getElementById(id);
const STAGES = ['capture', 'scan', 'adjust', 'reading', 'review', 'sent'];

// The most pixels the reader is handed. Recognition time and the size of the filed JPEG
// both grow with area, so the cap is on area and not on the long edge. A docket is three
// or four times longer than it is wide, and a 2000 px long-edge cap took a docket-shaped
// crop of a 12 MP frame down to 538 px across, where its print is too small to read. Kept
// whole the same crop is 810x3009, 2.4 MP. 2000 x 2000 is the most the old cap ever let
// through, so the worst case costs what it always did.
const MAX_PIXELS = 2000 * 2000;
const JPEG_QUALITY = 0.85;
const MAX_UPLOAD = 8 * 1024 * 1024;   // what the picker accepts before any resizing
const MAX_PDF = 3.5 * 1024 * 1024;    // a PDF cannot be resized, so it must fit the 4 MB server cap as-is

// A reading with every field found and the GST agreeing with the total. Nothing more is
// worth another pass over the image.
const COMPLETE = 10;

const REMEMBER = 'yarvo.receipt.person';
const JOBS = 'yarvo.receipt.jobs';
const PENDING = 'yarvo.receipt.pending';
const KEY = 'yarvo.receipt.key';
// Suppliers already filed, with their ABNs, kept from the last filing: the reader recalls an ABN it only
// half read, and names a supplier the way it was filed before.
const FILED = 'yarvo.receipt.suppliers';
// Which payment method each card paid with, keyed by the card's last four digits or POWERPASS, learned
// from what a person picks. Kept on this phone only; the digits are never filed.
const CARDS = 'yarvo.receipt.cards';

let lastRead = null;   // what the reader made of the docket on the form, filed beside what was sent
let lastCard = '';     // the card key read off it

let capture = null;   // the page being read: { dataUrl, mediaType, name }, and once read its text and words
// Every page read so far for this purchase, in order, the one on screen last. A long docket in two photos,
// a two page invoice, an invoice and its card slip: all read together as one receipt and filed in one folder.
let pages = [];
let session = null;   // the open camera, while the scan stage is up
let still = null;     // the full resolution frame the shutter took
let quad = null;      // its four corners, as found and then as dragged

/* ---------------------------------------------------------------- storage
   Every localStorage call is wrapped: private windows and locked-down browsers throw
   on access rather than returning null, and a receipt must still be sendable there. */
const store = {
  get(key, fallback = null) {
    try { const v = localStorage.getItem(key); return v === null ? fallback : JSON.parse(v); }
    catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); return true; }
    catch { return false; }
  },
  drop(key) { try { localStorage.removeItem(key); } catch { /* nothing to do */ } },
};

/* ---------------------------------------------------------------- stages */
function show(stage) {
  for (const s of STAGES) $(`stage-${s}`).hidden = s !== stage;
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function say(el, text, kind) {
  el.className = `msg ${kind}`;
  el.textContent = text || '';
}

function sayList(el, lead, items, kind) {
  el.className = `msg ${kind}`;
  el.innerHTML = '';
  if (!items.length) { el.textContent = ''; return; }
  el.append(lead);
  const ul = document.createElement('ul');
  for (const item of items) {
    const li = document.createElement('li');
    li.textContent = item;          // textContent, never innerHTML: this text can carry
    ul.append(li);                  // a supplier name read off a photo
  }
  el.append(ul);
}

/* ---------------------------------------------------------------- capture */
function fillSelect(el, values, placeholder) {
  el.innerHTML = '';
  const blank = new Option(placeholder, '');
  blank.disabled = true; blank.selected = true;
  el.append(blank, ...values.map((v) => new Option(v, v)));
}

/* Resize, then touch up the ink. Every version comes back: read() tries them in order and
   keeps whichever actually read best, because flattening the lighting rescues a shadowed
   docket while a stronger gain rescues a sun-blown one and can cost a creased one. */
async function prepare(source) {
  const scale = Math.min(1, Math.sqrt(MAX_PIXELS / (source.width * source.height)));
  let w = Math.round(source.width * scale), h = Math.round(source.height * scale);
  let canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  let ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(source, 0, 0, w, h);
  source.close?.();

  /* A page whose print runs down it, a landscape A4 sheet shot with the phone turned, takes a quarter turn
     clockwise before anything reads or files it. Whether that left it upside down is read()'s question. */
  let runs = null;
  try {
    const touched = enhance(ctx.getImageData(0, 0, w, h), TREATMENTS[0]);
    runs = textRuns({ data: touched.data, width: w, height: h });
    if (runs === 'down') {
      const upright = document.createElement('canvas');
      upright.width = h; upright.height = w;
      const uctx = upright.getContext('2d', { willReadFrequently: true });
      uctx.setTransform(0, 1, -1, 0, h, 0);
      uctx.drawImage(canvas, 0, 0);
      uctx.setTransform(1, 0, 0, 1, 0, 0);
      canvas = upright; ctx = uctx; [w, h] = [h, w];
    }
  } catch {
    // Out of memory on a large image: read it the way it came.
  }

  const original = canvas.toDataURL('image/jpeg', JPEG_QUALITY);

  /* Every rung of the ladder is prepared here, while the crew is still looking at the
     photograph. The treatment itself is tens of milliseconds; it is the recognition that
     costs seconds, and read() only pays for the rungs it actually needs.

     The touch-up leaves a grey image rather than a black and white one, so JPEG is still
     the right codec. */
  const treatments = [];
  try {
    const pixels = ctx.getImageData(0, 0, w, h);
    for (const treatment of TREATMENTS) {
      const result = enhance(pixels, treatment);
      if (!looksReadable(result)) continue;
      ctx.putImageData(new ImageData(result.data, w, h), 0, 0);
      treatments.push({ name: treatment.name, dataUrl: canvas.toDataURL('image/jpeg', JPEG_QUALITY) });
    }
  } catch {
    // A tainted canvas, or out of memory on a large image. The untouched photo still works.
  }

  return { original, treatments, runs };
}

/* An image turned by quarter turns clockwise. Through an <img>: the page's policy lets an image load a
   data: address and does not let fetch() read one. */
async function turned(dataUrl, quarters) {
  const img = new Image();
  img.src = dataUrl;
  await img.decode();
  const odd = quarters % 2 === 1;
  const canvas = document.createElement('canvas');
  canvas.width = odd ? img.naturalHeight : img.naturalWidth;
  canvas.height = odd ? img.naturalWidth : img.naturalHeight;
  const ctx = canvas.getContext('2d');
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate((quarters * Math.PI) / 2);
  ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);
  return canvas.toDataURL('image/jpeg', JPEG_QUALITY);
}

function readAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result);
    fr.onerror = () => reject(new Error('The file could not be read off this device.'));
    fr.readAsDataURL(file);
  });
}

async function onFile(file) {
  const msg = $('capture-msg');
  say(msg, '', 'bad');
  if (!file) return;

  const isPdf = file.type === 'application/pdf';
  if (!isPdf && !file.type.startsWith('image/')) {
    return say(msg, `${file.name} is a ${file.type || 'file of unknown type'}. Send an image or a PDF.`, 'bad');
  }
  if (isPdf && file.size > MAX_PDF) {
    return say(msg, `That PDF is ${(file.size / 1048576).toFixed(1)} MB, over the 3.5 MB limit. Send a photo of the receipt instead.`, 'bad');
  }
  if (file.size > MAX_UPLOAD) {
    return say(msg, `That file is ${(file.size / 1048576).toFixed(1)} MB, over the 8 MB limit.`, 'bad');
  }

  try {
    if (isPdf) {
      const dataUrl = await readAsDataUrl(file);
      capture = { dataUrl, original: dataUrl, treatments: [], mediaType: 'application/pdf', name: file.name };
    } else {
      // createImageBitmap with imageOrientation:'from-image' applies the EXIF rotation, so
      // a receipt shot in portrait is not read on its side, and the JPEG the canvas writes
      // converts the HEIC an iPhone shoots by default into something readable.
      const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
      return await toCapture(bitmap, file.name);
    }
  } catch (err) {
    // HEIC picked from the library is the usual cause outside Safari: no other browser
    // decodes it, so name the fix rather than printing a decode error.
    return say(msg, `That image could not be opened (${err.message}). If it came out of an iPhone photo library, take the photo through this page instead.`, 'bad');
  }

  showPreview('');            // a PDF has nothing to show
  show('reading');
  await read();
}

/* Anything a canvas can draw: the bitmap decoded off a picked file, or the crop the
   scanner cut out of a photograph. Both reach the reader the same way from here. */
async function toCapture(source, name, extra = {}) {
  const { original, treatments, runs } = await prepare(source);
  // The touched-up image is what is sent, as asked. read() swaps in whichever version
  // actually read best, and the preview always shows the one that will be filed.
  capture = { dataUrl: treatments[0]?.dataUrl ?? original, original, treatments, runs,
              mediaType: 'image/jpeg', name, ...extra };
  showPreview(capture.dataUrl);
  show('reading');
  await read();
}

/* Both previews show the image that will actually be sent, so what is on screen at the
   review step is what is filed. read() calls this again if it decides
   the untouched photograph read better than the touched-up one. */
function showPreview(src) {
  for (const id of ['reading-preview', 'review-preview']) {
    $(id).src = src;
    $(id).hidden = !src;
  }
}

/* ---------------------------------------------------------------- scanning
   The live camera, the outline it draws on the receipt, and the corners that can be
   dragged after the shutter has gone. Everything that touches pixels is in scan.js; this
   is the wiring, the stage changes and the dragging. */
async function openScanner() {
  say($('capture-msg'), '', 'bad');
  $('scan-hint').textContent = 'Position the receipt in view';
  show('scan');
  session = await startScan($('scan-video'), $('scan-overlay'), {
    onState: ({ hint }) => { $('scan-hint').textContent = hint; },
    onShot: (frame, corners, info) => { session = null; shot = info ?? null; toAdjust(frame, corners); },
    onError: (err) => {
      // Refused, or no camera on this device at all. The file capture card is still there
      // and still works, so name the reason and leave them to it.
      session = null;
      show('capture');
      say($('capture-msg'), `The camera could not be opened (${err.message}). Take a photo or pick a file instead.`, 'bad');
    },
  });
}

function closeScanner() {
  session?.stop();
  session = null;
}

/* A tenth in from each edge, for when the detector found nothing. Something to drag beats
   four corners piled in one place. */
const INSET = [{ x: 0.1, y: 0.1 }, { x: 0.9, y: 0.1 }, { x: 0.9, y: 0.9 }, { x: 0.1, y: 0.9 }];

function toAdjust(frame, corners) {
  still = frame;
  quad = corners ?? INSET.map((p) => ({ x: p.x * frame.width, y: p.y * frame.height }));
  say($('adjust-msg'), corners
    ? 'Drag a corner if the outline missed an edge of the receipt.'
    : 'The edges could not be picked out, so drag the four corners onto them.', 'note');
  show('adjust');
  drawAdjust();
}

function drawAdjust() {
  const canvas = $('adjust-canvas');
  const width = $('adjust-frame').clientWidth || 320;
  const scale = width / still.width;
  const height = still.height * scale;
  const dpr = Math.min(2, window.devicePixelRatio || 1);

  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  canvas.style.height = `${height}px`;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.drawImage(still, 0, 0, width, height);

  const trace = () => {
    ctx.moveTo(quad[0].x * scale, quad[0].y * scale);
    for (const p of quad.slice(1)) ctx.lineTo(p.x * scale, p.y * scale);
    ctx.closePath();
  };

  // Everything outside the quad is dimmed, which is the whole readout: what is bright is
  // what gets sent.
  ctx.beginPath();
  ctx.rect(0, 0, width, height);
  trace();
  ctx.fillStyle = 'rgba(30,26,22,.55)';
  ctx.fill('evenodd');

  ctx.beginPath();
  trace();
  ctx.strokeStyle = '#00A6A0';
  ctx.lineWidth = 2;
  ctx.lineJoin = 'round';
  ctx.stroke();

  for (let i = 0; i < 4; i++) {
    handles[i].style.left = `${quad[i].x * scale}px`;
    handles[i].style.top = `${quad[i].y * scale}px`;
  }
}

/* One handle per corner, built once. Buttons rather than plain elements, so a corner can
   be nudged with the arrow keys at a desk as well as dragged with a thumb on site. */
const handles = ['top left', 'top right', 'bottom right', 'bottom left'].map((where, i) => {
  const handle = document.createElement('button');
  handle.type = 'button';
  handle.className = 'handle';
  handle.setAttribute('aria-label', `Move the ${where} corner`);

  const put = (x, y) => {
    quad[i] = { x: Math.max(0, Math.min(still.width, x)), y: Math.max(0, Math.min(still.height, y)) };
    drawAdjust();
  };

  handle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);   // the thumb leaves the 44 px target immediately
    handle.dataset.dragging = '1';
  });
  handle.addEventListener('pointermove', (e) => {
    if (!handle.dataset.dragging) return;
    const box = $('adjust-canvas').getBoundingClientRect();
    put(((e.clientX - box.left) / box.width) * still.width,
        ((e.clientY - box.top) / box.height) * still.height);
  });
  for (const type of ['pointerup', 'pointercancel']) {
    handle.addEventListener(type, () => { delete handle.dataset.dragging; });
  }
  handle.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 20 : 4;
    const move = { ArrowLeft: [-step, 0], ArrowRight: [step, 0],
                   ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
    if (!move) return;
    e.preventDefault();
    put(quad[i].x + move[0], quad[i].y + move[1]);
  });
  return handle;
});

async function useScan() {
  if (!usableQuad(quad, still.width, still.height)) {
    return say($('adjust-msg'), 'Those four corners do not make a shape that can be flattened. Drag them back onto the corners of the receipt.', 'bad');
  }
  const ctx = still.getContext('2d', { willReadFrequently: true });
  const cut = warp(ctx.getImageData(0, 0, still.width, still.height), quad, MAX_PIXELS);
  const canvas = document.createElement('canvas');
  canvas.width = cut.width; canvas.height = cut.height;
  canvas.getContext('2d').putImageData(new ImageData(cut.data, cut.width, cut.height), 0, 0);
  await toCapture(canvas, 'scan.jpg', scanRecord());
}

/* How the scan went, filed with the receipt so the finder can be tuned on what really happens: whether
   the shutter fired by itself, how long it took, where the finder put the corners and where a person
   moved them to, as fractions of the frame. When the finder needed help (nothing found, the shutter
   pressed, or a corner moved more than 2% of the frame) the frame itself goes too, at 1200 px, so the
   failure can be replayed against the next version of the finder. */
let shot = null;
const MOVED_ENOUGH = 0.02;

function scanRecord() {
  if (!shot || !still) return {};
  const at = (p) => ({ x: Math.round((p.x / still.width) * 1e4) / 1e4, y: Math.round((p.y / still.height) * 1e4) / 1e4 });
  const corners = quad.map(at);
  const moved = shot.found
    ? Math.max(...corners.map((p, i) => Math.hypot((p.x - shot.found[i].x) * still.width, (p.y - shot.found[i].y) * still.height)))
      / Math.max(still.width, still.height)
    : null;
  // shot.found is already in fractions of the frame; only rounded here.
  const found = shot.found ? shot.found.map((p) => ({ x: Math.round(p.x * 1e4) / 1e4, y: Math.round(p.y * 1e4) / 1e4 })) : null;
  const scan = { auto: !!shot.auto, ms: shot.ms, found, corners, moved: moved === null ? null : Math.round(moved * 1000) / 1000,
                 why: shot.why ?? null, frame: [still.width, still.height] };
  const helped = !shot.auto || !shot.found || moved > MOVED_ENOUGH;
  if (!helped) return { scan };
  const fit = Math.min(1, 1200 / Math.max(still.width, still.height));
  const small = document.createElement('canvas');
  small.width = Math.round(still.width * fit); small.height = Math.round(still.height * fit);
  small.getContext('2d').drawImage(still, 0, 0, small.width, small.height);
  return { scan, frame: small.toDataURL('image/jpeg', 0.8) };
}

/* ---------------------------------------------------------------- read
   Recognition runs here, in the browser. A PDF has no pixels to recognise without a
   renderer, so it goes straight to the form rather than pretending to read it. */
/* Every page of the purchase read as one docket, in order: the supplier off the first, the total off
   whichever carries it, and the GST checked against that total as on a single page. */
const readAll = (list) => parseReceipt(list.map((p) => p.text ?? '').join('\n'),
                                       list.flatMap((p) => p.words ?? []), { filed: store.get(FILED, []) });

/* The page is read: it joins the others, and the form is filled from all of them. What a person had
   already typed over on the form for the earlier pages stays as they typed it. */
function readDone(reading, problem) {
  const kept = pages.length ? typedOver() : null;
  capture.treatments = capture.treatments?.slice(0, 1) ?? [];   // the rest were only for reading
  pages.push(capture);
  showPages();
  toReview(reading, problem);
  if (kept) putBack(kept);
}

async function read() {
  if (capture.mediaType === 'application/pdf') {
    capture.text = ''; capture.words = [];
    return pages.some((p) => p.text)
      ? readDone(readAll([...pages, capture]), '')
      : readDone(null, 'A PDF is attached as it is, without being read. Type the fields in.');
  }

  const label = $('reading-text');
  const say_ = (said, progress) => {
    label.textContent = progress === null || progress <= 0
      ? `${said}…`
      : `${said}… ${Math.round(progress * 100)}%`;
  };

  /* The laptop test server reads with three OCR readers combined (serve.mjs --read), which got
     every field of four real scans where Tesseract alone got 6 of 24. Where the route is not
     there, which is every deployed site, the answer is not JSON and the phone reads for itself. */
  // The laptop route reads one photo on its own, so it is asked about the first page only.
  if (!pages.length) {
    try {
      say_('Reading the receipt', null);
      const res = await fetch('/api/read', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dataUrl: capture.dataUrl }),
      });
      if (res.ok && (res.headers.get('content-type') ?? '').includes('application/json')) {
        const body = await res.json();
        if (body.fields) {
          showPreview(capture.dataUrl);
          label.textContent = 'Reading the receipt…';
          capture.text = body.text ?? ''; capture.words = body.words ?? [];
          return readDone(body.fields, '');
        }
      }
    } catch {
      // No route, or no signal: read on the phone.
    }
  }

  // Each version of this page is scored by what it makes of the purchase together with the pages before it.
  const readOnce = async (dataUrl) => {
    const { text, words, meanConfidence } = await readImage(dataUrl, say_);
    return { text, words, meanConfidence, reading: readAll([...pages, { text, words }]) };
  };

  /* Climb the ladder: read the gently touched-up image, and only reach for a stronger
     treatment, or the untouched photograph, if the reading that came back was incomplete.
     Most receipts stop on the first rung. Whichever version won is the one kept, previewed
     and filed, so what the record holds is what was actually read. */
  try {
    let rungs = [...capture.treatments, { name: 'original', dataUrl: capture.original }];
    let best = await readOnce(rungs[0].dataUrl);

    /* Unsure of the first rung: the page may be upside down, or on its side where its print did not say
       which way it ran. The other ways are read and the surest kept, and every version of the page is
       turned to match, so what is filed is what was read. */
    if (best.meanConfidence !== null && best.meanConfidence < UPRIGHT_CONFIDENCE) {
      let turn = 0;
      for (const quarters of capture.runs ? [2] : [2, 1, 3]) {
        say_('Trying the page the other way up', null);
        const tried = await readOnce(await turned(rungs[0].dataUrl, quarters));
        if (tried.meanConfidence > best.meanConfidence) { best = tried; turn = quarters; }
        if (best.meanConfidence >= UPRIGHT_CONFIDENCE) break;
      }
      if (turn) {
        rungs = await Promise.all(rungs.map(async (r) => ({ ...r, dataUrl: await turned(r.dataUrl, turn) })));
        capture.original = rungs.at(-1).dataUrl;
        capture.treatments = rungs.slice(0, -1);
      }
    }

    let bestScore = parseQuality(best.reading), bestUrl = rungs[0].dataUrl;
    for (let i = 1; i < rungs.length && bestScore < COMPLETE; i++) {
      say_('Trying again on a cleaner copy', null);
      const got = await readOnce(rungs[i].dataUrl);
      const score = parseQuality(got.reading);
      if (score > bestScore) { best = got; bestScore = score; bestUrl = rungs[i].dataUrl; }
    }

    capture.dataUrl = bestUrl;
    capture.text = best.text; capture.words = best.words;
    showPreview(bestUrl);
    readDone(best.reading, '');
  } catch (err) {
    capture.text = ''; capture.words = [];
    const problem = `The ${pages.length ? 'page' : 'receipt'} could not be read on this device (${err.message}).`;
    readDone(pages.some((p) => p.text) ? readAll(pages) : null, problem);
  } finally {
    label.textContent = 'Reading the receipt…';
  }
}

/* What a person typed over on the form: each field the phone filled in and they changed, the people when
   someone else is sending, and the category picked for each item. Kept across another page being read. */
function typedOver() {
  if (!lastRead) return {};
  const now = collect();
  const flat = (v) => String(v ?? '').replace(/\s/g, '').toLowerCase();
  const same = (f) => (['total', 'gst'].includes(f)
    ? Math.abs((Number(now[f]) || 0) - (Number(lastRead[f]) || 0)) < 0.005
    : flat(now[f]) === flat(lastRead[f]));
  const kept = Object.fromEntries(['supplier', 'store', 'abn', 'date', 'time', 'reference', 'total', 'gst', 'payment', 'purchasedBy']
    .filter((f) => f in lastRead && !same(f)).map((f) => [f, now[f]]));
  if (now.otherSender) Object.assign(kept, { otherSender: true, sentBy: now.sentBy, purchasedBy: now.purchasedBy });
  kept.categories = new Map(items.filter((i) => i.category).map((i) => [`${i.description}|${i.line}`, i.category]));
  return kept;
}

function putBack(kept) {
  const box = { supplier: 'f-supplier', store: 'f-store', abn: 'f-abn', date: 'f-date', time: 'f-time', reference: 'f-reference',
                total: 'f-total', gst: 'f-gst', payment: 'f-payment', purchasedBy: 'f-by' };
  for (const [f, id] of Object.entries(box)) {
    if (!(f in kept)) continue;
    $(id).value = kept[f];
    $(id).classList.remove('unsure');
  }
  if (kept.otherSender) setPeople(kept.purchasedBy, true, kept.sentBy);
  items.forEach((item, i) => {
    const category = kept.categories?.get(`${item.description}|${item.line}`);
    if (!category || item.category) return;
    item.category = category;
    $('items-list').children[i].querySelector('select').value = category;
  });
}

/* ---------------------------------------------------------------- pages
   A strip of every page once there are two, each with Remove, and the button that adds the next. */
function showPages() {
  const strip = $('review-pages');
  strip.replaceChildren(...(pages.length > 1 ? pages.map((p, i) => {
    const figure = document.createElement('figure');
    if (p.mediaType === 'application/pdf') {
      const pdf = document.createElement('span');
      pdf.textContent = 'PDF';
      figure.append(pdf);
    } else {
      const img = document.createElement('img');
      img.src = p.dataUrl;
      img.alt = `Page ${i + 1}`;
      figure.append(img);
    }
    const caption = document.createElement('figcaption');
    caption.textContent = `Page ${i + 1}`;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'linky';
    remove.textContent = 'Remove';
    remove.setAttribute('aria-label', `Remove page ${i + 1}`);
    remove.addEventListener('click', () => removePage(i));
    figure.append(caption, remove);
    return figure;
  }) : []));
  strip.hidden = pages.length < 2;
  const full = pages.length >= MAX_PAGES;
  $('add-page').disabled = full;
  $('add-page').textContent = full ? `${MAX_PAGES} pages is the most for one receipt` : 'Add another page';
}

/* Another page of the same purchase: back to the capture card, which says which page it is taking. */
function addPage() {
  closeScanner();
  $('camera').value = '';
  $('file').value = '';
  say($('capture-msg'), '', 'bad');
  pageNote();
  show('capture');
}

function pageNote() {
  const adding = pages.length > 0;
  $('capture-page').hidden = !adding;
  $('capture-back').hidden = !adding;
  $('capture-page').textContent = adding
    ? `Page ${pages.length + 1} of this receipt: photograph the next page, or the card slip that goes with it.` : '';
}

/* A page taken by mistake comes out, and the rest are read again from what they already said, which
   needs no second pass of the reader. */
function removePage(i) {
  const kept = typedOver();
  pages.splice(i, 1);
  capture = pages.at(-1);
  showPreview(capture.mediaType === 'application/pdf' ? '' : capture.dataUrl);
  showPages();
  const anyText = pages.some((p) => p.text);
  toReview(anyText ? readAll(pages) : null,
           anyText ? '' : 'Nothing was read off the page that is left. Type the fields in.');
  putBack(kept);
}

/* The item lines read off the docket, one row each, and sent with the receipt. Read only: a person
   checks them against the photo, which is the record, and a code is listed only once its check digit
   passed, so there is nothing on a phone keyboard worth retyping. */
let items = [];

function showItems(list) {
  items = Array.isArray(list) ? list : [];
  const amount = (v) => (v === null || v === undefined || v === '' ? '?' : money(v));
  $('items-list').replaceChildren(...items.map((item, index) => {
    const li = document.createElement('li');
    li.dataset.code = item.code ?? '';
    const what = document.createElement('span');
    what.textContent = item.description ?? '';          // textContent: this came off a photo
    const sum = document.createElement('b');
    sum.textContent = `${item.qty ?? '?'} × ${amount(item.unit)} = ${amount(item.line)}`;
    const code = document.createElement('small');
    // A supermarket line has no code at all, which is not the same as one that failed its check digit.
    code.textContent = item.code || (item.coded === false ? '' : 'Code not read');
    // Each item carries its own category. The first pick fills every item still blank, so a docket of
    // one kind of thing is one tap and a mixed one is a tap per odd one out.
    const pick = document.createElement('select');
    pick.className = 'field';
    pick.setAttribute('aria-label', `Category for ${item.description || `item ${index + 1}`}`);
    fillSelect(pick, CATEGORIES, 'Category');
    pick.value = CATEGORIES.includes(item.category) ? item.category : '';
    pick.addEventListener('change', () => {
      item.category = pick.value;
      items.forEach((other, i) => {
        if (other.category) return;
        other.category = pick.value;
        $('items-list').children[i].querySelector('select').value = pick.value;
      });
      pick.classList.remove('bad');
    });
    li.append(what, sum, code, pick);
    return li;
  }));
  $('items').hidden = !items.length;
  // The docket's own category is what its items come to, so its picker steps aside while there are items.
  $('category-row').hidden = items.length > 0;
  $('items').classList.remove('unsure');
}

function toReview(read, problem) {
  const r = read || {};
  // Nothing read (a PDF, a failed read) is filed as a blank reading, so every field typed in is named.
  const seen = read && !problem ? r : {};
  lastRead = { supplier: seen.supplier ?? '', store: seen.store ?? '', abn: seen.abn ?? '', date: seen.date ?? '',
               time: seen.time ?? '', reference: seen.reference ?? '', total: seen.total ?? 0, gst: seen.gst ?? 0,
               items: (seen.items ?? []).length };
  lastCard = r.card || '';
  const paidBy = lastCard ? store.get(CARDS, {})[lastCard] : '';
  $('f-supplier').value = r.supplier ?? '';
  $('f-store').value = r.store ?? '';
  showItems(r.items);
  $('f-date').value = /^\d{4}-\d{2}-\d{2}$/.test(r.date ?? '') ? r.date : '';
  $('f-time').value = /^\d{2}:\d{2}$/.test(r.time ?? '') ? r.time : '';
  $('f-reference').value = r.reference ?? '';
  $('f-total').value = money(r.total);
  $('f-gst').value = money(r.gst);
  $('f-abn').value = r.abn ? formatAbn(r.abn) : '';
  setPeople(store.get(REMEMBER, '') || '', false);

  for (const el of document.querySelectorAll('.field.unsure')) el.classList.remove('unsure');

  const notes = [];
  if (problem) {
    notes.push(`${problem}`);
  } else {
    // The parser says which fields it could not stand behind, and why. Those get marked
    // on the field itself as well as listed, so the note and the box agree.
    for (const field of r.check ?? []) {
      const el = $(FIELD_OF_PARSED[field]);
      if (el) el.classList.add('unsure');
      if (r.why?.[field]) notes.push(r.why[field]);
    }
    for (const field of r.missing ?? []) {
      if (field === 'total') notes.push('No total could be found on it, so type that one in.');
      if (field === 'supplier') notes.push('The supplier name could not be read, which is normal when it is a logo.');
    }
    if (r.abn && !r.check?.includes('abn')) notes.push(`The ABN ${formatAbn(r.abn)} passed its check digits, so that one is right.`);
    if (paidBy && PAYMENTS.includes(paidBy)) {
      $('f-payment').value = paidBy;
      notes.push(`Paid with the ${paidBy}, the same card as last time. Change it if that is wrong.`);
    }
    // The parser has already proved the GST when it agrees with the total or with the docket's
    // taxable lines, and a note that contradicts that proof is the warning the crew learns to skip.
    for (const check of [checkGst(r.total, r.gst, r.items)]) {
      if (check.level !== 'ok' && r.total && !(check.level === 'note' && r.corroborated)) notes.push(check.message);
    }
  }
  // What the phone filled in by itself, the learned card and the remembered name, so a change to either is named too.
  lastRead.payment = $('f-payment').value;
  lastRead.purchasedBy = $('f-by').value.trim();
  const unique = [...new Set(notes)];
  sayList($('read-msg'), unique.length === 1 ? '' : 'Before you send:', unique, problem ? 'bad' : 'note');
  if (unique.length === 1) $('read-msg').textContent = unique[0];

  say($('form-msg'), '', 'bad');
  show('review');
}

/* ---------------------------------------------------------------- who
   Purchased by is whoever bought it, and most receipts are sent by that person, so Sent by stays
   hidden until the tick says otherwise. The name this phone remembers is its user's, the
   sender's: ticking the box moves it across to Sent by and leaves Purchased by for the buyer. */
function setPeople(purchasedBy, other, sentBy = '') {
  $('f-by').value = purchasedBy;
  $('f-other-sender').checked = other;
  $('f-sent-by').value = sentBy;
  $('sent-by-row').hidden = !other;
}

function onOtherSender() {
  const other = $('f-other-sender').checked;
  $('sent-by-row').hidden = !other;
  if (other && !$('f-sent-by').value.trim()) {
    $('f-sent-by').value = $('f-by').value.trim();
    $('f-by').value = '';
    $('f-by').focus();
  } else if (!other && !$('f-by').value.trim()) {
    $('f-by').value = $('f-sent-by').value.trim();
  }
}

/* ---------------------------------------------------------------- send */
function collect() {
  return {
    supplier: $('f-supplier').value.trim(),
    store: $('f-store').value.trim(),
    date: $('f-date').value,
    time: $('f-time').value,
    reference: $('f-reference').value.trim(),
    total: $('f-total').value.trim(),
    gst: $('f-gst').value.trim(),
    abn: $('f-abn').value.replace(/\s/g, '').trim(),
    purchasedBy: $('f-by').value.trim(),
    otherSender: $('f-other-sender').checked,
    sentBy: ($('f-other-sender').checked ? $('f-sent-by') : $('f-by')).value.trim(),
    payment: $('f-payment').value,
    category: items.length ? docketCategory(items) : $('f-category').value,
    job: $('f-job').value.trim(),
    note: $('f-note').value.trim(),
    items,
  };
}

// The parser names its fields; these are the boxes they land in.
const FIELD_OF_PARSED = { supplier: 'f-supplier', store: 'f-store', date: 'f-date', time: 'f-time', total: 'f-total',
                          gst: 'f-gst', reference: 'f-reference', abn: 'f-abn', items: 'items' };

const FIELD_OF = { Supplier: 'f-supplier', Date: 'f-date', Total: 'f-total', GST: 'f-gst',
                   ABN: 'f-abn', 'Purchased by': 'f-by', 'Sent by': 'f-sent-by', Time: 'f-time', Category: 'f-category',
                   'Payment method': 'f-payment' };

function markBad(errors) {
  for (const el of document.querySelectorAll('.field.bad')) el.classList.remove('bad');
  let first = null;
  for (const [label, id] of Object.entries(FIELD_OF)) {
    if (errors.some((e) => e.startsWith(label))) {
      $(id).classList.add('bad');
      first ??= $(id);
    }
  }
  // "Item 2 (FENCE POST STEEL ULTRAPOST) needs a category": the picker on that item.
  for (const e of errors) {
    const n = /^Item (\d+) /.exec(e);
    const pick = n && $('items-list').children[Number(n[1]) - 1]?.querySelector('select');
    if (pick) { pick.classList.add('bad'); first ??= pick; }
  }
  first?.focus({ preventScroll: false });
}

async function send(event) {
  event.preventDefault();
  const receipt = collect();
  const { ok, errors } = validateSubmission(receipt);
  if (!ok) {
    sayList($('form-msg'), errors.length === 1 ? '' : 'Fix these first:', errors, 'bad');
    if (errors.length === 1) $('form-msg').textContent = errors[0];
    markBad(errors);
    return;
  }
  for (const el of document.querySelectorAll('.field.bad')) el.classList.remove('bad');

  // The first page goes where a one page receipt always has; the rest under `more`, in order.
  const [first, ...rest] = pages;
  const payload = { receipt, ...pagePayload(first) };
  if (rest.length) payload.more = rest.map(pagePayload);
  if (lastRead) payload.read = lastRead;

  // What a person picks is what this card pays with, so the next docket paid with it is filled in.
  if (lastCard && PAYMENTS.includes(receipt.payment)) store.set(CARDS, { ...store.get(CARDS, {}), [lastCard]: receipt.payment });
  // The name this phone keeps is its user's, which is the sender's.
  store.set(REMEMBER, receipt.sentBy || receipt.purchasedBy);
  if (receipt.job) {
    store.set(JOBS, [receipt.job, ...store.get(JOBS, []).filter((j) => j !== receipt.job)].slice(0, 12));
    fillJobs();
  }

  // Into the queue before anything leaves the phone. It leaves the queue only when GitHub has the commit.
  let entry = null;
  try { entry = await queue.add(payload); } catch { /* held nowhere: deliver says so if the send fails */ }
  await deliver(payload, entry);
}

/* One page as it is sent. Both versions of a photo are filed: the colour original and the black and white
   touch-up, and the camera frame when the finder needed help. */
function pagePayload(p) {
  const out = { image: { dataUrl: p.dataUrl, mediaType: p.mediaType } };
  if (p.mediaType !== 'application/pdf' && p.original) {
    out.photos = { colour: p.original, bw: p.treatments?.[0]?.dataUrl ?? p.dataUrl };
    if (p.frame) out.photos.frame = p.frame;
  }
  if (p.scan) out.scan = p.scan;
  return out;
}

/* One receipt to GitHub, learning the suppliers on file from the answer. Shared by Send and the queue. */
async function fileOne(payload) {
  const filed = await fileReceipt(githubIO({ repo: REPO, branch: BRANCH, token: store.get(KEY, '') }), payload);
  if (filed.known) store.set(FILED, filed.known);
  return filed;
}

async function deliver(payload, entry) {
  const button = $('send');
  button.disabled = true;
  button.textContent = 'Sending…';
  say($('form-msg'), '', 'bad');

  try {
    const filed = await fileOne(payload);
    if (entry) await queue.remove(entry.id);
    // Already filed: sending again cannot succeed, so the phone stops holding it.
    if (filed.duplicate) {
      say($('form-msg'), `This receipt is already filed as "${filed.duplicate}". To send it again, delete that folder from ${REPO} first.`, 'bad');
      return;
    }
    sent(payload.receipt, filed, 1 + (payload.more?.length ?? 0));
    sendWaiting();   // and anything held from earlier, now there is signal
  } catch (err) {
    if (err.invalid) {
      // It can never be filed as it stands, so it is not kept: the form is still here to fix it on.
      if (entry) await queue.remove(entry.id);
      say($('form-msg'), err.message, 'bad');
      return;
    }
    if (entry) await queue.failed(entry.id, reasonFor(err));
    if (err.noToken || err.badToken) $('key-setup').open = true;
    if (!entry) {
      say($('form-msg'), `${reasonFor(err)} This phone would not hold a copy, so do not close the page: press Send again once you have signal.`, 'bad');
      return;
    }
    waiting(payload.receipt, err, 1 + (payload.more?.length ?? 0));
  } finally {
    button.disabled = false;
    button.textContent = 'Send receipt';
    showQueue();
  }
}

const reasonFor = (err) => (err?.offline ? 'There is no signal.' : err?.message || 'The send did not finish.');

/* Held on the phone, not filed yet. The crew carries on scanning; the queue files it when it can. */
function waiting(receipt, err, pageCount = 1) {
  $('sent-title').textContent = 'Saved on this phone';
  const memoryOnly = queue.kind === 'memory'
    ? ' This browser will not keep it if the page is closed, so leave it open until it sends.' : '';
  $('sent-lede').textContent = `${reasonFor(err)} It sends by itself when the phone has signal and the app is open, or tap Send now at the top.${memoryOnly}`;
  detailRows(receipt, null, pageCount);
  show('sent');
}

function sent(receipt, filed, pageCount = 1) {
  $('sent-title').textContent = 'Receipt filed';
  $('sent-lede').textContent = `Filed under ${filed.vendor} in the receipts record.`;
  detailRows(receipt, filed, pageCount);
  show('sent');
}

function detailRows(receipt, filed, pageCount = 1) {
  const detail = $('sent-detail');
  detail.innerHTML = '';
  const rows = [['Supplier', receipt.supplier], ['Date', [auDate(receipt.date), receipt.time].filter(Boolean).join(' ')],
                ['Total', `$${money(receipt.total)}`], ['GST', `$${money(receipt.gst)}`],
                ['Category', receipt.category], ['Purchased by', receipt.purchasedBy]];
  if (receipt.otherSender) rows.push(['Sent by', receipt.sentBy]);
  if (receipt.store) rows.splice(1, 0, ['Store', receipt.store]);
  if (receipt.job) rows.push(['Job', receipt.job]);
  if (receipt.items?.length) rows.push(['Items', String(receipt.items.length)]);
  if (pageCount > 1) rows.push(['Pages', String(pageCount)]);
  if (filed) rows.unshift(['Internal reference', filed.ref]);
  for (const [term, value] of rows) {
    const dt = document.createElement('dt'); dt.textContent = term;
    const dd = document.createElement('dd'); dd.textContent = value;
    detail.append(dt, dd);
  }
}

/* The remembered jobs are rebuilt every time the form comes back, not once at startup:
   a job entered on the first receipt of the day has to be offered on the second without
   reloading the page. */
function fillJobs() {
  const list = $('jobs');
  list.innerHTML = '';
  list.append(...store.get(JOBS, []).map((j) => new Option(j)));
}

/* ---------------------------------------------------------------- reset */
function reset() {
  closeScanner();
  capture = null;
  pages = [];
  showPages();
  pageNote();
  still = null;
  shot = null;
  quad = null;
  $('camera').value = '';
  $('file').value = '';
  $('form').reset();
  showItems([]);
  setPeople(store.get(REMEMBER, '') || '', false);
  fillJobs();
  for (const el of document.querySelectorAll('.field.bad, .field.unsure')) el.classList.remove('bad', 'unsure');
  say($('capture-msg'), '', 'bad');
  say($('read-msg'), '', 'note');
  say($('form-msg'), '', 'bad');
  show('capture');
}

/* ---------------------------------------------------------------- waiting receipts
   Everything in the queue, listed at the top of every stage, with Send now. Each can be discarded, with
   a second tap, because a discarded receipt is gone. */
const queue = await openQueue();

const button = (text, onClick) => {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'btn ghost';
  b.textContent = text;
  b.addEventListener('click', onClick);
  return b;
};

async function showQueue(said = '') {
  const banner = $('pending');
  const held = await queue.list().catch(() => []);
  banner.replaceChildren();
  if (!held.length && !said) return;
  if (said) {
    const p = document.createElement('p');
    p.textContent = said;
    banner.append(p);
  }
  if (!held.length) return;
  const head = document.createElement('p');
  head.textContent = held.length === 1 ? '1 receipt is waiting to send.' : `${held.length} receipts are waiting to send.`;
  banner.append(head);
  const list = document.createElement('ul');
  for (const e of held) {
    const r = e.payload.receipt ?? {};
    const li = document.createElement('li');
    // textContent throughout: the supplier came off a photo.
    const what = document.createElement('span');
    what.textContent = `${r.supplier || 'Receipt'}, $${money(r.total)}, ${auDate(r.date)}${e.error ? `. ${e.error}` : ''}`;
    let armed = false;
    const drop = button('Discard', async () => {
      if (!armed) { armed = true; drop.textContent = 'Tap again to discard'; return; }
      await queue.remove(e.id);
      showQueue();
    });
    li.append(what, drop);
    list.append(li);
  }
  banner.append(list, button('Send now', () => sendWaiting(true)));
}

/* Files everything waiting, oldest first. Runs when the app opens, when the phone gets signal back, when
   the app comes back to the front, after a receipt files, and on Send now. One run at a time. */
let draining = false;
async function sendWaiting(asked = false) {
  if (draining) return;
  if (!store.get(KEY, '')) { if (asked) { $('key-setup').open = true; showQueue('Paste the receipts code at the foot of the page first.'); } return; }
  draining = true;
  try {
    if (!(await queue.list()).length) return;
    const outcomes = await drain(queue, fileOne);
    const filed = outcomes.filter((o) => o.filed && !o.filed.duplicate).length;
    const dupes = outcomes.filter((o) => o.filed?.duplicate).map((o) => o.filed.duplicate);
    const stuck = outcomes.find((o) => o.error);
    const said = [filed ? `${filed} waiting receipt${filed === 1 ? '' : 's'} filed.` : '',
                  ...dupes.map((d) => `One was already filed as "${d}", so it was not filed again.`),
                  stuck && asked ? reasonFor(stuck.error) : ''].filter(Boolean).join(' ');
    if (stuck?.error?.badToken || stuck?.error?.noToken) $('key-setup').open = true;
    await showQueue(said);
  } finally {
    draining = false;
  }
}

/* A receipt held by the page before 2026-11-28 sat in one localStorage slot. It moves into the queue. */
async function adoptOldPending() {
  const old = store.get(PENDING);
  if (!old?.receipt || !old?.image) return;
  try { await queue.add(old); store.drop(PENDING); } catch { /* left where it was, to try again next open */ }
}

/* ---------------------------------------------------------------- start */

fillSelect($('f-category'), CATEGORIES, 'Pick one');
fillSelect($('f-payment'), PAYMENTS, 'Pick one');
setPeople(store.get(REMEMBER, '') || '', false);
fillJobs();

for (const id of ['camera', 'file']) {
  $(id).addEventListener('change', (e) => onFile(e.target.files[0]));
}

/* The live scanner takes the place of the camera input wherever the browser will open a
   stream. Where it will not (an insecure origin, a machine with no camera, a permission
   already refused) the page is exactly what it was before. */
if (cameraAvailable()) {
  $('scan-start').hidden = false;
  $('drop').hidden = true;
  $('scan-start').addEventListener('click', openScanner);
  $('scan-shoot').addEventListener('click', () => session?.shoot());
  $('scan-cancel').addEventListener('click', () => { closeScanner(); show('capture'); });
  $('adjust-retake').addEventListener('click', openScanner);
  $('adjust-use').addEventListener('click', useScan);
  $('adjust-frame').append(...handles);

  // The stage owns the camera, so anything that takes the page away has to give it back:
  // a left-open stream is a light burning in someone's pocket.
  window.addEventListener('pagehide', closeScanner);
  document.addEventListener('visibilitychange', () => { if (document.hidden) closeScanner(); });
  window.addEventListener('resize', () => { if (still && !$('stage-adjust').hidden) drawAdjust(); });
}
$('form').addEventListener('submit', send);
$('f-other-sender').addEventListener('change', onOtherSender);
$('discard').addEventListener('click', reset);
$('add-page').addEventListener('click', addPage);
$('capture-back').addEventListener('click', () => show('review'));
$('again').addEventListener('click', reset);

// Drag and drop, for the admin doing a batch at a desk rather than on a site. The whole
// capture card takes the drop, not the camera card: on a desk with a webcam the camera
// card is the one that gets hidden, and dropping a file onto the page has to keep working.
const zone = $('stage-capture');
const lit = () => ($('drop').hidden ? $('scan-start') : $('drop'));
for (const type of ['dragenter', 'dragover']) {
  zone.addEventListener(type, (e) => { e.preventDefault(); lit().classList.add('over'); });
}
for (const type of ['dragleave', 'drop']) {
  zone.addEventListener(type, (e) => { e.preventDefault(); lit().classList.remove('over'); });
}
zone.addEventListener('drop', (e) => onFile(e.dataTransfer?.files?.[0]));

/* ---------------------------------------------------------------- receipts code
   The code is a GitHub token that can only read and write the receipts repo. A link carrying it ends
   #k=<code>, and the code stays in the address: an iPhone home screen app keeps its storage apart from
   Safari's, so the address it is added from is the only way the code reaches it. */
function useKey() {
  const p = new URLSearchParams(location.hash.slice(1));
  const fromLink = p.get('k')?.trim();
  if (fromLink) store.set(KEY, fromLink);
  const key = store.get(KEY, '');
  if (key && !fromLink) {
    p.set('k', key);
    history.replaceState(null, '', `${location.pathname}${location.search}#${p}`);
  }
  $('key-setup').open = !key;
  $('key-state').textContent = key
    ? 'This phone has its receipts code. Paste a new one here only if it was replaced.'
    : 'This phone has no receipts code yet, so a receipt cannot be filed. Paste the code you were given.';
}

$('key-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const key = $('key-input').value.trim();
  if (!key) return;
  const p = new URLSearchParams(location.hash.slice(1));
  p.set('k', key);
  history.replaceState(null, '', `${location.pathname}${location.search}#${p}`);
  $('key-input').value = '';
  useKey();
});
window.addEventListener('hashchange', useKey);
useKey();

await adoptOldPending();
showQueue();
sendWaiting();
window.addEventListener('online', () => sendWaiting());
document.addEventListener('visibilitychange', () => { if (!document.hidden) sendWaiting(); });

/* The service worker keeps the app and its reader on the phone, so it opens and reads with no signal.
   On a first visit the page waits for it to take charge, up to four seconds, before fetching the
   reader, so the reader's files pass through it and are kept. */
const offlineReady = 'serviceWorker' in navigator
  ? navigator.serviceWorker.register('sw.js').then(() => (navigator.serviceWorker.controller ? null : new Promise((done) => {
    navigator.serviceWorker.addEventListener('controllerchange', done, { once: true });
    setTimeout(done, 4000);
  }))).catch(() => {})
  : Promise.resolve();

// The reader's files are 13 MB on a first visit. Fetching them now, rather than when a
// photo arrives, is the difference between a wait the crew notices and one they do not.
offlineReady.then(() => warmUp());
