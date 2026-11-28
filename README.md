# Yarvo receipt scanner

An app on the phone, set up the way Box Stock is. Photograph a receipt on site, the tax invoice
fields are read off it on the handset, you check them and send. Each receipt lands as one commit
in the private repo `Yarvo-Pty-Ltd/receipts-data`, filed by vendor with both photos, and a GitHub
Action there rebuilds `transactions.xlsx`.

The page is static, served by GitHub Pages at https://yarvo-pty-ltd.github.io/receipt-scanner/
from the public repo `Yarvo-Pty-Ltd/receipt-scanner`. There is no server of Yarvo's anywhere:
the phone writes to the receipts repo itself, with a GitHub token that can reach that one repo
and nothing else. And it calls no paid service to read a receipt: recognition runs in the browser,
so there is no API key and no per-receipt cost.

## Layout

    public/index.html          the page, six stages, one shown at a time
    public/app.js              capture, resize, read, review, send
    public/scan.js             the live scanner: find the paper, cut it out square
    public/ocr.js              text recognition on the device, via Tesseract
    public/enhance.js          the ink touch-up, a pure function over pixels
    public/parse.js            OCR text to the seven fields, a pure function
    public/combine.js          several readers' parsed fields into one reading, a pure function
    public/rows.js             OCR boxes into lines of text, turned back by the photo's tilt
    public/checks.js           ABN checksum, GST arithmetic, date and field rules
    public/css/app.css         the theme, tokens copied from the website
    public/css/fonts.css       copied verbatim from the website
    public/assets/ocr/         the vendored recognition engine and English language data
    public/file.js             where a receipt is filed, its reference, the duplicate check, the commit
    public/github.js           the receipts repo over GitHub's Git Data API, one commit per receipt
    public/config.js           the receipts repo's name and branch
    public/queue.js            receipts waiting to be filed, in IndexedDB, until GitHub confirms each
    public/sw.js               the service worker that keeps the app and its reader for no signal
    public/manifest.webmanifest  the home screen app, deliberately with no start_url
    public/assets/icons/       the home screen icon and its sizes
    .github/workflows/pages.yml  publishes public/ to GitHub Pages on every push to main
    data-repo/record.yml       the Action that lives in receipts-data, kept here as its source
    record.py                  rebuilds transactions.xlsx and index.json from the receipt folders
    serve.mjs                  a local server, for testing on a phone or in a browser test
    dev-mirror.mjs             runs the dependency-bearing tests off Google Drive
    verify.mjs                 parse, brand, secret, coverage, OCR and README checks
    test.mjs                   field logic, 56 checks
    test-parse.mjs             the parser against real OCR output, 82 checks
    test-combine.mjs           the combination and the row grouping, 18 checks
    test-enhance.mjs           the touch-up on hand-built fixtures, 39 checks
    test-scan.mjs              the corner finder, the crop and the live hold, 53 checks
    bench.mjs                  scores the reader against bench/, field by field
    bench/                     thirteen awkward receipts, each with a declared truth
    bench/photograph.mjs       puts one of them on a bench, at an angle, under a light
    bench/scan.mjs             scores the corner finder against where the paper was placed
    bench/field.mjs            replays every camera frame filed from the field against the finder
    bench/real/                8 iPhone frames of a docket on a white bench, at detector size
    fake-github.mjs            the slice of GitHub's API github.js uses, in memory
    test-file.mjs              filing through the fake GitHub, 43 checks
    test-queue.mjs             the queue of waiting receipts, 11 checks
    test-save.mjs              filing, then record.py and the workbook, Excel recalculating it
    live-test.mjs              the live site filing to the real repo, on a scratch branch
    browser-test.mjs           the real page in a real browser, 48 checks
    ocr-fixtures.json          captured Tesseract output for three receipts
    compare-tokens.mjs         proves the theme has not drifted from the website
    check-assets.mjs           proves every font and image reference resolves
    gates/GATES.md             the acceptance ledger

`public/checks.js` is run by the Send button on the form and again by `file.js` on the cleaned
fields before anything is committed. There is no server, so someone holding the receipts code
who bypasses the page bypasses the checks too. The repo history is the remedy: every receipt is
a commit, and a bad one is reverted.

The project has **no runtime dependencies**. `package.json` lists none.

## Scanning

The camera stage is the app's own scanner, the way Apple's Notes scans a document, rather
than a handoff to the phone's camera app. `getUserMedia` opens the back camera, the
detector runs on every tenth frame at 320 px, the outline it finds is drawn over the
preview, and the shutter goes off by itself once the four corners have held within 2% of
the frame for six readings in a row, a little over half a second, on a docket filling at
least a fifth of the view. Further away than that it still draws the outline and says to
move closer, but leaves the shutter alone. There is a shutter button for a receipt that
will not settle, and it takes whatever outline is on screen.

The still is a video frame, so the camera is asked for its full resolution. Asked for 1080p,
an iPhone 12 handed over 1080x1920 and cut a Bunnings docket out at 291x1070, where the
print is 7 px tall and nothing on it read. Asked for more, the same phone gives 3024x4032.

After the shot the four corners can be dragged onto the paper, and the crop is cut along
them, deskewed to a rectangle, and handed to the reader. A corner in the wrong place is
worse than no crop at all, which is why that screen exists rather than sending the crop
straight through.

Where the browser will not open a camera, which is an insecure origin, a machine with no
camera, or a permission already refused, the page falls back to the file capture card it
had before with the reason on screen. The picker and drag and drop are untouched either
way.

### Saying what is wrong

From 2026-11-28 the finder says why it took nothing from a frame, and the hint names the fix: the paper
runs off the top and bottom (a long docket: move back until both ends show), off one side (centre it),
too far away, too dark, or something lying on it. Before, every refusal waited two seconds and then said
to find a darker surface, which is the wrong advice for a long docket running off the picture.

A docket fires the shutter by itself when it fills a fifth of the frame, or when it is 600 px or more
across its short side on the full frame (`MIN_ACROSS`). Pixels across the paper are what make print
readable: the Bunnings docket read nothing cut out 291 px across and read whole at 810. A long Coles
docket filmed end to end in a 3024x4032 frame is under a fifth of the frame and still about 700 px
across, so it fires on the second rule. A docket too long to get that many pixels across is told to
tap the shutter.

### Learning from the field

Each scanned receipt files how the scan went, under `scan` in `details.json`: whether the shutter fired
by itself, how long it took, where the finder put the corners and where a person left them, as fractions
of the frame, and why the finder found nothing if it did not. When the finder needed help (nothing
found, the shutter pressed, or a corner moved more than 2% of the frame) the camera frame itself is
filed as `frame.jpg`, at 1200 px. The workbook's Scan column (T) reads `auto`, `auto, corners moved 4%`
or `shutter button, nothing found (dark)`.

`node bench/field.mjs` runs the finder over every `frame.jpg` in `receipts/` (git pull first) and
scores it against the corners a person left. That is the test set for the next change to the finder:
the 13 bench scenes and 8 white-bench frames are what it was tuned on, and they are not where the crew
scans.

### Finding the paper

The textbook document finder is Canny plus a Hough transform: pull every edge, vote for
straight lines, take the four strongest. On a receipt that goes wrong in a way it does not
on a page of A4, because a docket is covered in horizontal rules and the print itself lines
up into ladders of edges that out-vote the paper's own boundary. What is reliably true
instead is that the paper is the brightest large thing in the frame. So the detector splits
bright from dark with Otsu's threshold, takes the largest connected piece, and reads the
corners off its convex hull: the four points reaching furthest along the diagonals of the
smallest rectangle that contains it, which is what lets a docket be found at any rotation
rather than assuming it is roughly upright.

Three steps around that, each one a receipt that failed without it:

1. **Subtract a wide local average first.** A shadow lying across the scene puts the paper
   under it below the brightness of lit bench elsewhere in the frame, and one cut through
   the whole histogram then keeps the lit half of the docket and throws the rest away: 425
   px of corner error on the shadowed docket, which is a third of the frame. The window is
   45% of the long edge. Swept at 0.9 down to 0.2: everything from 0.55 to 0.3 scores the
   same, and at 0.25 the average starts subtracting the paper itself and nine of the
   thirteen receipts stop being found at all.
2. **Close the mask before looking for pieces.** Print severs paper. A line of type across
   a thin part of the sheet, or a solid dark header, splits the bright region in two and
   the larger half becomes "the document" with the supplier name cropped off the top.
   Growing the mask by two pixels and shrinking it back bridges that without moving the
   paper's own edge.
3. **Refuse to guess.** Four ways: the two brightness classes have to sit at least 18
   levels apart, which is what "there is no document here" looks like; the quad has to
   cover between 10% and 98.5% of the frame; the bright region has to fill at least 70% of
   the quad, which is what rejects two separate bright patches whose corners describe a
   rectangle of mostly bench; and no side of the quad may lie along the edge of the
   picture, because that is where the paper left the frame rather than where it ends. The
   edge pass under Pale surfaces is held to the same four.

### Pale surfaces

The first field test put a Bunnings docket on a white bench, and the lock found it on 1
frame of 8 from the phone. The brightness split cannot work there: the bench measured 183
to 195 left of the docket and 120 to 143 right of it, with the paper at 157 to 178, so the
paper is darker than the bench on one side and brighter on the other. Where the split did
return something, it was a stretch of lit bench with the paper in it.

So the detector runs a second pass on every frame. It marks steps of 12 levels or more
between neighbours two pixels apart, bridges gaps of 3 pixels, and floods in from the border
over everything that is not an edge. What the flood cannot reach is the sheet: its outline,
its print and the paper between. The corners come from the smallest rectangle around that
region, not its extremes, because the region tapers to the last line of print while the
rectangle keeps the sheet's full width.

When both passes answer, the brightness quad is kept. On the 13 bench scenes it lands within
13 px where the edge box lands 21 to 169 px out, and its area is 0.66 to 0.94 of the box's.
A brightness quad more than 1.5 times the edge box's area has taken bench with the paper,
and the edge box replaces it; on the white-bench frame where that happened it was 2.5.

`bench/real/` holds 8 of those frames at the 320 px the detector works at, which leaves the
docket too small to read, with corners marked by hand on the full frames.
`bench/scan.mjs` scores them after the bench scenes. Before the edge pass: found on 1 of 8,
within 2% of the frame on none. After: found on 8 of 8, within 2% on 7, and the bench scenes
still 13 of 13 at the same corner errors. The two passes cost 12.9 ms on the slowest of
those frames on this desktop, against 7.9 ms for the brightness pass alone.

Two limits. The frames are one docket on one bench, so 7 of 8 measures that bench and not
every pale surface. And the edge pass needs an edge: a synthetic pale bench whose paper
casts a 1 px shadow is found within 5 px, and the same bench with no shadow misses by 25.

The live hold forgives one missed reading, because a detector that refuses one frame in a
run would otherwise restart the six-reading count every time. After 2 s with nothing found
the hint says to use a darker surface or tap the shutter.

### What the crop is worth

`bench/photograph.mjs` puts each of the thirteen benchmark receipts on a timber bench, at
an angle, under a light, in a 2000 px frame, smaller than the 3024x4032 an iPhone 12 gives
the page, so the bench errs on the hard side. It hands back the four corners it placed the paper on, so the corner error is measured
against the placement rather than against what the detector says about it.

    node dev-mirror.mjs bench/scan.mjs           the corner error, receipt by receipt
    node dev-mirror.mjs bench/scan.mjs --write   and the scenes and crops as PNGs to look at
    node dev-mirror.mjs bench/sweep.mjs          re-run the sweep that set the shadow window

**Every one of the thirteen is found, and every one within 2% of the frame**, which is the
40 px that keeps the print and loses the bench. The worst single corner across the whole
set is 12.8 px, and no receipt averages worse than 9.2 px.

Then the fields, which is the measure that does not depend on the corner truth at all:

    node dev-mirror.mjs bench.mjs --scan --against-flat

**30 of 78 fields reading the photographs whole, 74 of 78 after finding the corners and
cutting the paper out, no receipt worse.** Reading a photograph of a docket lying on a
bench without cropping it is close to useless, which is the whole argument for the scanner
existing. The four that still miss are a sun-blown header and an ABN lost to camera shake,
both of which are gone from the photograph rather than from the crop.

Two things measured and not kept. Blowing a small crop up to the full 2000 px cost two
fields, one of them a total read as 1264.35 for 1284.35, so the crop is scaled down to the
cap and never up to it. The cap is 4 MP of area, not 2000 px of long edge: a long-edge cap
took a docket-shaped crop of a 12 MP frame down to 538 px across, and kept whole it is
810x3009, still under the old worst case of 2000x2000. Widening the closing radius past two pixels changed nothing on any
of the thirteen, so it stayed at two.

The detector costs 7 ms a frame at 320 px on this desktop, so it runs ten times a second
next to the preview rather than in a worker. It fits the frame's long edge to 320 px, not
its width: a phone held upright hands over 1080x1920, and fitting that to 320 wide would
leave three times the pixels to work on for no more precision. Most of that used to be the closing: written
as a minimum and a maximum over the window it took 8.4 ms of 13, and a summed-area table
answers "any pixel set" and "every pixel set" in constant time per pixel instead. The
corners are identical either way, which `bench/scan.mjs` is what proved.

## How a receipt is read

The photograph is touched up, Tesseract turns it into text, and a regex layer turns that
text into fields. None of it needs a model, an account or a network call.

### Several pages, one purchase

Add another page, under the photo on the check screen, takes the next page of the same
purchase: the rest of a docket too long for one photo, page two of an invoice, or the card slip
that goes with it. Every page is read and the text of all of them is parsed as one docket, in
order, so the supplier comes off the first page and the total off whichever page prints it, and
the GST is checked against that total as it would be on one page. Anything a person typed over
on the form stays as typed when the next page is read. A page taken by mistake comes out with
Remove, and the rest are parsed again from the text they already gave, with no second read.
All the pages file in one folder (see Where receipts go).

### A page on its side

A landscape A4 invoice photographed with the phone turned, or turned on the desk to fill an
upright picture, reaches the reader on its side, and Tesseract reads nothing off that. Before
reading, `textRuns()` in `enhance.js` looks at which way the print runs: lines of print leave
empty rows of paper between them and almost no empty columns. Print running down the page
takes a quarter turn clockwise. The pixels cannot say which of the two sides is the top, so
when the reader's mean confidence on the first rung is under 60 the page is read turned half
way as well and the surer reading kept. Upright pages read at 74 to 94 on the bench and every
wrong turn at 28 to 50. A page the pixels say nothing about (tilted, or nearly blank) is read
as it came, then turned half and quarter ways if the reader is unsure. Every version of the
page is turned to match, so what is filed is what was read.

`node dev-mirror.mjs bench.mjs --scan --turned` turns each scanned bench page on its side
both ways and reads it through that rule. On 2026-11-29 it read 85 of 90 fields each way,
the same as upright.

### Touching up the ink

Photographs of receipts fail in two different ways, and it took measuring to see that they
need opposite treatments.

The obvious fix is adaptive thresholding: decide ink or paper per pixel and hand the
recogniser clean black on white. That was written first and measured, and it scored 56 of
78 against a baseline of 70. It rescued the shadowed docket outright, 2 of 6 to 6 of 6,
and destroyed the faded and blurred ones — 6 of 6 down to 1, 2 and 1. On a faded docket the
ink sits a few levels below the paper, so any cutoff either drops strokes or fragments
them, and Tesseract reads the fragments as other letters. It wants the greys.

So the touch-up keeps them. Three steps, none of which throws information away:

1. **Flat field.** Divide each pixel by the average of the region around it, so paper reads
   white wherever it sits in the frame and a shadow or a patch of glare stops mattering.
2. **Local gain where the contrast is crushed.** Evening the brightness is not enough: sun
   on the paper compresses a region's whole range, and on the benchmark's glare receipt the
   ink under the highlight sat about fifteen levels below its paper where the same print
   elsewhere sat two hundred below. The ink depth is scaled by how much local contrast the
   region has lost, capped so paper grain does not become speckle.
3. **Global stretch.** With the lighting even, one curve over the whole image is safe, and
   that is what lifts faint print. Percentile ends, so one dark speck cannot set the range.

A single strength could not serve every receipt. Swept against the benchmark, the gentle
setting leaves a sun-blown header unreadable and the strong one recovers it while
amplifying the creases on a folded docket into something the recogniser reads as print. The
best single compromise reached 76 of 78. So the reader climbs a ladder instead: gentle
touch-up, stronger touch-up, then the untouched photograph, stopping as soon as a reading
comes back complete — every field found and the GST agreeing with the total. Most receipts
finish on the first rung and never pay for the rest.

**70 of 78 without it, 78 of 78 with it, no receipt worse than before.** The touched-up
image is what gets filed, so the record holds the legible version and the one that was
actually read.

The interesting part is not the extraction, it is deciding which fields can be trusted,
because OCR misreads digits and a wrong number in accounts is worse than a missing one.
Three kinds of evidence, in order of strength:

**The ABN proves itself.** Eleven digits with a weighted checksum. On the test fixtures
Tesseract read a Bunnings ABN ending 175 when the receipt says 179; the checksum rejected
it and the field was left blank rather than filed as fact. A validated ABN is certain,
whatever the recognition confidence said.

**The money figures check each other.** A GST-inclusive total carries one eleventh in tax.
When the two agree to the cent they corroborate each other, and a single misread digit in
either breaks the match and puts both up for checking.

**The date cannot be checked, so it is always confirmed.** Nothing else on a receipt
corroborates it, and it is the field Tesseract misread most often in testing. Per-word
confidence does not rescue it: measured across the fixtures, wrong values scored 87, 79,
72 and 68 while correct values scored 96, 96, 93, 92, 90, 88 and 85. No threshold
separates them, so the date is marked for a look every time rather than trusted when its
score happens to look acceptable. Confidence is used only to catch the badly mangled,
below 75.

The supplier name is the weakest field, because a trading name is usually a logo with no
label and nothing to check it against. It is also the safest to get wrong and the fastest
for a person to retype.

Where the ABN is one the parser knows, the supplier is named by the ABN instead of by the
top of the docket. The first real receipt, a Bunnings docket scanned on an iPhone 12, has
its trading name as a logo, and the parser sent the store printed under it, MT GRAVATT. The
table is `SUPPLIERS` in `public/parse.js`, one line per supplier; check an ABN on
abr.business.gov.au before adding it. Yarvo's own ABN is never taken as the supplier's,
because a trade invoice can print the customer's ABN beside the supplier's.

### Item lines and the store

Bunnings starts each item line with a 13 digit EAN-13 product code and prints the quantity, unit
price and line total under the description. The parser reads each item as code, description,
quantity, unit price and line total. The code proves itself the way the ABN does: its last digit is a
check digit, and any one misread digit fails it. Across 72 readings of the two codes on the Mt
Gravatt docket by 9 readers, 12 were misread and all 12 failed, so none reached the list. A code that
fails is left blank and its item is still listed, put up for checking.

The amounts check each other. A line total is quantity times unit price, and the lines add up to the
total. Where the lines as read do not add up and quantity times price does, to the cent, the line
totals are taken from quantity times price: gutenye read $71.44 as 71.43 and 71.41, and Tesseract as
871.44. Nothing else is corrected, and a list that still does not add up is put up for checking.
Twelve to fourteen digits then a word start an item, never eleven, which is an unlabelled ABN. None of
the 13 benchmark receipts prints a code, and `bench.mjs` prints how many items it found on them, which
has to be 0.

`combine.js` matches items across readers on their codes, so an item no reader read a valid code for
is left off, and the total then says something is missing. On the 4 saved scans of the docket the
three laptop readers combined list both items right; Tesseract alone, the phone's reader, read 4 of
the 8 codes.

The store is the branch under the trading name: "MT GRAVATT" on the Bunnings docket, "Mt Gravatt
North, 1329 Logan Rd" on Hungry Jack's. It is read upward from the ABN line, or the date when no ABN
line came through, past the legal name and the phone number, with the chain's own name taken off. When
the customer's details sit just above that line the store is left blank, because the lines there are
Yarvo's address. The review screen shows it as an editable Store field and the items as a list whose
amounts and codes are read only, each with a Category picker. Looking a product up online by its code waits on the Bunnings developer portal: their search
page answers it, but their robots.txt disallows `/search`.

## The benchmark

`bench/` holds fifteen deliberately awkward receipts. Nine layout cases (a plain docket,
a faded one, a condensed face, one shot at an angle, dot matrix, a fifteen-item docket, an A4
multi-column trade invoice, and full A4 sheets upright and landscape, both addressed to Yarvo
so Yarvo's own name and ABN sit on the page) and six that are hard to see at all: a shadow across the
page, sun blowing out the header, thermal paper faded almost to nothing, a shed at dusk,
missed focus, and a docket creased from a pocket. Each declares its own truth in the markup
that renders it, so the score is never inferred from the reader's own output.

    node dev-mirror.mjs bench.mjs                     score without the touch-up
    node dev-mirror.mjs bench.mjs --enhance           score with it
    node dev-mirror.mjs bench.mjs --against-baseline  compare with the recorded baseline
    node bench/generate.mjs                           re-render the images (needs a browser)

`bench/baseline.json` records what the reader scores **without** the touch-up, 70 of 78. It
is both the number the touch-up has to beat and the regression guard for parser work.

Measured before anything was changed: **37 of 42 fields**. After the fixes below:
**42 of 42, no regressions.** The baseline is committed in `bench/baseline.json` so the
improvement is measured rather than claimed.

Four of the five failures were parser defects, not recognition failures, and one of them
was serious:

**A four figure total read as its last three digits.** The money pattern had no left
boundary, so `TOTAL 1284.35` matched `284.35` — a thousand dollars out, silently, on any
amount printed without a thousands separator. It only stayed hidden because the test
receipts happened to use commas. This is the strongest argument for the benchmark existing.

**A subtotal was read as the GST.** `Subtotal (ex GST) 1284.35` names GST and carries
money, and the A4 invoice put it above the real tax line.

**The supplier became the customer.** OCR welds multi-column headers together, so
`REECE PTY LTD TAX INVOICE` arrived as one line; rejecting it for containing a document
label threw the name away and left the parser reading `Account: YARVO POOLS`.

**A lost decimal point.** Condensed print returned `TOTAL GST 3752` for 37.52. The digits
are recovered as cents, but only when the total's one-eleventh confirms them, so it can
never invent a figure.

**A skewed photo split a label from its amount**, returning `ER 8.24` and `TOTAL GST` on
separate lines in the wrong order. A label line carrying no money now accepts a bare
amount immediately beside it, guarded by the same arithmetic ceiling: GST can never exceed
one eleventh of the total. Only GST gets this; the same trick on the total would swallow a
line item and there is nothing to check it against.

Known limits: the benchmark is synthetic, so it measures conditions I could reproduce
rather than conditions your crew will actually produce. A trading name set only as a logo
is not text at all and no amount of processing recovers it. Deskewing before recognition is
the remaining lever, and it is untried because nothing in the set still needs it.

## Set up on a phone

The receipts code is a fine-grained GitHub token that can only read and write
`receipts-data`. Box Stock uses the same scheme with its own token; make a separate one here, so
either can be cut off without the other.

### Make the receipts code (once)

1. Open https://github.com/settings/personal-access-tokens/new
2. Name: `receipts phones`. Resource owner: `Yarvo-Pty-Ltd`.
3. Expiration: the longest offered. GitHub emails before it runs out.
4. Repository access: Only select repositories > `receipts-data`.
5. Permissions > Repository > Contents: Read and write. Nothing else.
6. Generate, then copy the token (`github_pat_...`). If the org asks for approval, approve it
   under the org's Settings > Personal access tokens.

The token goes only on phones. Never commit it: `node verify.mjs secrets` fails on one.

### Put it on a phone

1. Open https://yarvo-pty-ltd.github.io/receipt-scanner/ in Safari.
2. Open Receipts code at the foot of the page, paste the token, Save code. The address now
   ends `#k=github_pat_...`.
3. Share > Add to Home Screen. The icon opens the app with the code.

Or send someone the whole link, `https://yarvo-pty-ltd.github.io/receipt-scanner/#k=<token>`,
and they do step 3. Anyone who has that link can file receipts, so send it the way you would
send a password.

`manifest.webmanifest` has no `start_url` on purpose. An iPhone home screen app keeps its storage
apart from Safari's, so the address it is added from is the only way the code reaches it, and
without a `start_url` the app opens at that address.

Icons live in `public/assets/icons/`: `icon-1024.png` is the master and the others are cut from
it. The art came from Codex imagegen with the Box Stock icon as its style reference, and the
wordmark on it is the site's own Inter Tight 700 in `#008A8A`, as on Box Stock.

### Change the code

Anyone with the link has the code, and with it can write to `receipts-data`. The history keeps
every version, so a bad change can be reverted. To cut off a lost phone, delete the token in
GitHub settings, make a new one, and paste it on every phone that should keep working. A phone
with a dead code says so when it sends, opens the code box, and holds the receipt until the new
code is in.

## No signal

A receipt goes into a queue on the phone (`public/queue.js`, in IndexedDB) before anything is sent, and
leaves it only when GitHub has the commit, or answers that it already has that receipt. With no signal
the Sent screen says "Saved on this phone", and the next receipt waits beside it: before 2026-11-28 the
page held one unsent receipt in one localStorage slot, and a second sent with no signal overwrote the
first. Everything waiting is listed at the top of the page with Send now, and each can be discarded with
a second tap. The queue files itself, oldest first, when the app opens, when the phone gets signal back,
when the app comes back to the front, and after any receipt files. iOS does not let a web app send in
the background, so a receipt waits until the app is next open with signal.

The service worker (`public/sw.js`) keeps the page, its scripts and the reader on the phone, so the app
opens, scans and reads with no signal once it has been opened with signal before. The page and scripts
are fetched fresh whenever there is signal, so a deploy arrives on the next open; the fonts, images and
OCR engine come from the phone first. On a first visit the page waits up to four seconds for the worker
before fetching the reader, so its files pass through and are kept.

The card that paid is read off the docket: the last four digits after a masked number (`***** 3206`), or
POWERPASS for a Bunnings trade account. The phone remembers which payment method a person picked for
that card and picks it on the next docket paid with it. The digits stay on the phone and are never filed.

## Where receipts go

Each send is one commit to `Yarvo-Pty-Ltd/receipts-data`, laid out by vendor:

    receipts-data/
      transactions.xlsx        rebuilt by the Action on every filing
      index.json               one entry per receipt, for the next reference and the duplicate check
      .github/workflows/record.yml
      captures/<vendor>/<receipt>/
        colour.jpg      the photo as taken, cropped and straightened
        bw.jpg          the black and white touch-up, the version that was read
        receipt.pdf     instead of the photos, when a PDF was picked
        details.json    the internal reference as ref, then the fields as sent: supplier, store,
                        ABN, date, reference, total, GST, category, payment card, job, purchased
                        by, sent by, the time printed on the receipt, note, the item lines, and
                        the send time in UTC
        colour-2.jpg    a second page of the same purchase, and bw-2.jpg, frame-2.jpg or
                        receipt-2.pdf beside it; -3 and on for more. details.json lists them
                        under pages, each with its own scan record. Ten pages at most

for example `captures/Bunnings Warehouse/R-260911-0717 Bunnings Warehouse 270.44/`. The vendor
folder is named the way the first receipt from that vendor named it, and a later receipt whose
supplier matches on letters and digits alone (`HUNGRY JACKS` against `Hungry Jack's`) files in
the same one. Receipts split by vendor on 2026-11-28; `record.py` still reads a receipt folder
left straight under `captures/` from before.

The commit is built with the Git Data API (blobs, a tree, a commit, then moving `main`), so a
receipt lands whole or not at all. The move names the commit it was built on. When another phone
filed in between, GitHub refuses it as not a fast forward, and the phone reads the repo again and
files on top, up to five tries. Photos already uploaded on a failed try are not sent again.

The internal reference is the date and time printed on the receipt: `R-260911-0717` is a docket
printed at 07:17 on 11 September 2026. Sorted, the references run in the order the receipts were
made, whatever order they were sent in, and a reference once handed out never changes. A running
count cannot do both: counted by time of day, an earlier receipt sent late would renumber every
later one. A receipt with no time printed takes `0000`, first that day, and a second receipt at the
same minute takes `-2`. The phone works the next one out from the folder names and `index.json`,
so a receipt deleted and sent again gets its reference back, unless another receipt at the same
minute was sent in between. The Sent screen shows it.

A receipt already filed is refused. When a send carries a reference that `index.json` already
lists from the same issuer (the same ABN, or the same supplier name when either receipt has no
ABN), nothing is committed, and the page names the folder and stops holding the receipt. To send
a receipt again, for example to correct its payment or job, delete its folder in the repo first.
An index entry whose folder is gone no longer counts. A receipt with no reference is never
matched, since two at one price on one day are two receipts.

### The workbook

The Action in `receipts-data` (source: `data-repo/record.yml`) runs on every push under
`captures/`. It fetches `record.py` from this repo's main branch, rebuilds `transactions.xlsx` and
`index.json` from the folders, and commits them as `github-actions[bot]`. A phone can file during
the rebuild, so a refused push starts over from the newest main rather than merging a workbook.

`record.py` rewrites the Transactions Log rows from every `details.json` in internal reference
order, which is receipt date and time rather than the order they were sent, so running it again
changes nothing and a deleted folder loses its row. The Folder column reads `<vendor>/<receipt>`
and links to it. The Dashboard is built once into the empty tab (totals,
by category, by payment, by month of receipt date) and left alone after that; By job at its
foot and the three payment card names are rewritten each run. Sent by, Receipt time, Store and
Internal reference came after the first Dashboard and sit at the end of the log, columns O, P, Q and
R, so its formulas on columns B to N kept their place. Column S, Corrected, lists the fields a person
typed in or changed from what the phone filled in (`store, total, payment`), `none` when they changed
nothing, and is blank for a receipt filed before 2026-11-28. What the phone filled in counts the card it
learned (`payment`) and the name it remembered (`purchasedBy`) as well as the reading, and a PDF or a
failed read counts as a blank reading, so every field typed is named. `details.json` keeps what the phone
filled in under `read`. Nothing about this shows on the phone. Column E, the reference printed on the docket, is headed
External reference. The Items tab holds a row per item line, with the
receipt's date, supplier, store, external reference and job beside the code, description, quantity,
unit price, line total, the item's category, its GST share, the docket's category and the internal
reference in column P, and is
rewritten from the folders each run like the log.

The categories are Materials, Tools, Hire, Consumables, Food, Bulk Landscaping Supplies and Other, as
of 2026-09-14. A docket with no item lines takes one Category. A docket with item lines is
categorised item by item: its own Category picker is hidden, each item gets one, and the first pick
fills every item still blank. The docket's category is what its items come to, their one category or
Mixed, and `checks.js` works it out the same way on the phone and in `file.js`.

By category on the Dashboard is rewritten every run. Each category's Total and GST are the dockets
wholly in that category, from the log, plus that category's lines from Mixed dockets, from the Items
tab; Receipts counts the dockets wholly in it, and the Mixed row counts mixed dockets. A Mixed
docket's GST is split across its lines by line total, the GST share column, which puts some GST
against a GST-free line on a docket that has one; the GST total stays exact. When a Mixed docket's
lines fall short of its total, By category falls short by the same amount, while Total spend does not.

`receipts/` in this folder is a clone of `receipts-data`, ignored by this repo. `git pull` there
brings down new receipts and the Action's workbook. To rebuild the workbook locally instead, close
it in Excel and run:

    python record.py "G:/My Drive/Yarvo/Admin/receipt-scanner/receipts"

Open in Excel, it cannot be written: the script says so, exits 2 and leaves the folders alone.

## Running it

    npm test                          the checks below, in order
    node test-save.mjs                filing, then the workbook, Excel recalculating it
    node dev-mirror.mjs serve.mjs     the page on localhost:8790
    node dev-mirror.mjs --browser     the real page in a real browser, filing to a fake GitHub
    node dev-mirror.mjs --live        the live site filing to receipts-data, on a scratch branch

`npm test` runs `verify.mjs`, `test.mjs`, `test-parse.mjs`, `test-combine.mjs`, `test-enhance.mjs`,
`test-scan.mjs`, `test-file.mjs`, `compare-tokens.mjs` and `check-assets.mjs`.

`serve.mjs` serves `public/` the way GitHub Pages does. `--read` adds `POST /api/read`,
which reads the photo on the laptop with Tesseract, PaddleOCR v4 (@gutenye/ocr-node) and
PaddleOCR v6 small (ppu-paddle-ocr) and combines them with `public/combine.js`; the page asks
it first and reads on the phone when the answer is not JSON, which is every deployed site.
Those three readers are not project dependencies: `--read` loads them from the reader bake-off
under `%TEMP%\ocr-bakeoff`. On the four saved scans of the Bunnings docket it read 24 of 24
fields, at 9 to 16 s a scan on this laptop, where Tesseract on the phone read 6.

A page on the laptop still files to the real `receipts-data` once it has a code, so test with
care or on a phone. Put it in front of a phone with Tailscale, since the camera needs HTTPS:

    tailscale serve --bg --https=10000 http://127.0.0.1:8790
    tailscale serve --https=10000 off      # when finished

`browser-test.mjs` is the only thing that exercises `app.js`, `scan.js` and `ocr.js`, and
it asserts that no request leaves the origin while a receipt is being read. It drives the
scanner through a fake camera: Chrome plays a Y4M file of a docket on a bench into
`getUserMedia`, so the auto-shutter has to fire on its own before the test can go on, and
a second page whose `getUserMedia` refuses proves the fallback to the file capture card. The
send goes to api.github.com as it does on a phone, and the test answers it from
`fake-github.mjs`, CORS headers included. It starts and stops its own server, and `--browser`
installs its driver into the mirror. puppeteer-core is deliberately not in `package.json`,
which has no dependencies at all.

`live-test.mjs` is the one test that touches the real repo. From the live github.io origin it
files a made-up receipt through the page's own modules onto a branch named `smoke-test`, reads
it back and deletes the branch, so `main`, the Action and the workbook never see it. It uses the
token `gh auth token` prints.

### Why dev-mirror.mjs exists

This project sits under `G:\My Drive`, and Google Drive's file provider cannot host
`node_modules`. `npm install` there emits about 1,900 lines of
`TAR_ENTRY_ERROR UNKNOWN: unknown error, write` and leaves every package's `package.json`
at 0 bytes, so the first import dies with `ERR_INVALID_PACKAGE_CONFIG`. `mklink /D` into
the Drive folder fails as well, so a symlinked `node_modules` is not a way around it.

`dev-mirror.mjs` copies the project to `%TEMP%\yarvo-receipt-scanner` and runs the tests
from there. Ordinary file writes to Drive are fine, which is why the 30 MB of vendored OCR
sits in the repo without trouble. The real fix is to keep the git clone off Drive.

## The vendored OCR engine

`public/assets/ocr/` holds the recognition engine and the English language data, about
30 MB in the repo. They are served from this site rather than a CDN, which keeps the
Content-Security-Policy tight and means the reader still works on a bad signal once cached.

A device downloads about 13 MB of that, once, then the browser keeps it in IndexedDB: the
language data, the worker, and exactly one of the three WebAssembly core builds. The
library picks the build at runtime from what the device supports — relaxed SIMD on a
current phone, plain SIMD next, unaccelerated on anything older. Vendoring only one of them
is the mistake that broke the first attempt, with the browser fetching a file that was not
there.

To update them, install `tesseract.js` and `tesseract.js-core` in a scratch directory, copy
across all twelve files, then run `node verify.mjs ocr`.

## Deploying

Push to `main`. `.github/workflows/pages.yml` publishes `public/` to GitHub Pages; the site is
live a minute later. GitHub Pages sends no headers of our choosing, so the Content-Security-Policy
rides in `index.html` as a meta tag. It allows `'wasm-unsafe-eval'`, which permits WebAssembly
only and not eval of JavaScript, because the recognition engine cannot instantiate without it,
and `connect-src` names `https://api.github.com`, where receipts are filed. Two protections the
Netlify headers gave cannot be set from a meta tag: `frame-ancestors` and `Permissions-Policy`.

Pushing a workflow file needs the `workflow` scope on the gh login, which it does not have by
default:

    gh auth refresh -h github.com -s workflow

`data-repo/record.yml` is copied by hand into `receipts-data` as `.github/workflows/record.yml`
when it changes.

## Still to decide

None of these block using the app.

1. **Hosting.** Settled on 2026-11-28: GitHub Pages and a private receipts repo, the way
   Box Stock runs. It replaces the Azure Static Web Apps plan of 2026-09-14 and the Netlify
   build before it, and with them the mail path.
2. **Who can file.** Anyone can open the page, but filing needs the receipts code, and
   anyone holding the code can write to `receipts-data`. That is the Box Stock trade: no
   login to build or forget, at the cost of a shared secret per phone. Per-person sign-in
   would attribute each receipt instead of trusting the typed name.
3. **Who in accounts reads the receipts.** Nobody outside the repo's collaborators can see
   `receipts-data` or its workbook. Whoever does Yarvo's books needs adding to the repo, or a
   copy of the workbook sent to them some other way.
4. **Where this repo lives.** Settled on 2026-11-28: `Yarvo-Pty-Ltd/receipt-scanner`. The
   working copy is still this folder on Drive, which is why `dev-mirror.mjs` exists.
5. **Old dockets in the mail plan.** Nothing was ever emailed: `MAIL_TO` was never set. The
   two receipts filed by the laptop server in September are the first two in `receipts-data`.
6. **Whether the reading is good enough.** It is free, so the only cost of it being wrong
   is typing. If faded dockets defeat it in the field, Azure AI Document Intelligence has a
   purpose-built receipt model on a free tier of 500 pages a month, well above Yarvo's
   volume. That would replace `ocr.js` and `parse.js` and leave everything else alone.

   Azure is on hold as of 2026-09-14. A bake-off of free readers ran instead: the same images
   through `parse.js`, six fields each. The real set is 3 scans of one crumpled Bunnings
   docket, 18 fields, read by eye off the docket. The benchmark is the 13 receipts in
   `bench/`, 78 fields, fed to every reader without the touch-up, which on its own takes
   Tesseract from 70 to 78. Times are medians on this desktop.

   | reader | real scans | benchmark | per image |
   |---|---|---|---|
   | tesseract.js 7.0.0, the reader the app uses | 5 of 18 | 70 of 78 | 316 ms |
   | RapidOCR 3.9.2 (Python), PaddleOCR v6 small | 11 of 18 | 71 of 78 | 888 ms |
   | @gutenye/ocr-node 1.4.8, PaddleOCR v4 mobile | 11 of 18 | 61 of 78 | 1058 ms |
   | ppu-paddle-ocr 6.6.0, PaddleOCR v6 small | 7 of 18 | 70 of 78 | 1193 ms |
   | ppu-paddle-ocr 6.6.0, v6 small, boxes grouped into rows | 6 of 18 | 69 of 78 | 908 ms |
   | ppu-paddle-ocr 6.6.0, PaddleOCR v6 tiny | 4 of 18 | 62 of 78 | 347 ms |
   | ppu-paddle-ocr 6.6.0, PaddleOCR v5 English mobile | 7 of 18 | 56 of 78 | 1254 ms |

   RapidOCR read twice as many real fields as Tesseract and matched it on the benchmark, but
   it is Python and cannot run in the browser. Of the readers that also run in a
   browser, @gutenye/ocr-node matched RapidOCR on the real scans and fell 10 fields behind on
   the benchmark. Eighteen fields off one docket cannot separate readers 2 to 6 fields apart,
   so this bake-off does not pick a winner; more real dockets from other suppliers are the
   next measurement, before anything replaces `ocr.js`. It did find a parser bug every
   reader was hitting: an ABN with another number printed beside it on its line was refused
   whole, now fixed in `findAbn`. The harness is scratch, in `%TEMP%\ocr-bakeoff`.
