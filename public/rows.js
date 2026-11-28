// OCR boxes into lines of text for parse.js.
//
// PaddleOCR readers return boxes, not lines: a receipt's label and its amount come back as two
// boxes on one printed line, and parse.js needs them on one line of text. A pure function.

/**
 * @param {{text: string, confidence: number, points: number[][]}[]} boxes
 *   confidence on Tesseract's 0-100 scale, points clockwise from the top left
 * @returns {{text: string, words: {text: string, confidence: number}[]}}
 */
export function rowsFromBoxes(boxes) {
  const valid = (boxes ?? []).filter((b) => String(b?.text ?? '').trim() && b.points?.length === 4);

  /* A skewed photograph tilts every line the same way, and grouping by plain height then pairs
     a label with the amount from the line beside it: on the benchmark's skewed docket every
     PaddleOCR reader produced "TOTAL 3.60" for a 96.40 docket. The median slope of the boxes'
     top edges is the tilt, and the boxes are turned back by it before grouping. */
  const slopes = valid.map((b) => Math.atan2(b.points[1][1] - b.points[0][1], b.points[1][0] - b.points[0][0]))
    .sort((a, b) => a - b);
  const tilt = slopes.length ? slopes[slopes.length >> 1] : 0;
  const cos = Math.cos(-tilt), sin = Math.sin(-tilt);

  const items = valid.map((b) => {
    const turned = b.points.map(([x, y]) => [x * cos - y * sin, x * sin + y * cos]);
    const ys = turned.map((p) => p[1]), xs = turned.map((p) => p[0]);
    const top = Math.min(...ys), bottom = Math.max(...ys);
    return { text: b.text.trim(), confidence: b.confidence, left: Math.min(...xs), mid: (top + bottom) / 2, height: bottom - top };
  }).sort((a, b) => a.mid - b.mid);

  // One row per printed line: boxes whose centres sit within half a box height of each other.
  const rows = [];
  for (const item of items) {
    const row = rows.find((r) => Math.abs(r.mid - item.mid) <= Math.max(r.height, item.height) * 0.5);
    if (row) { row.items.push(item); row.height = Math.max(row.height, item.height); }
    else rows.push({ mid: item.mid, height: item.height, items: [item] });
  }
  rows.sort((a, b) => a.mid - b.mid);

  return {
    text: rows.map((r) => r.items.sort((a, b) => a.left - b.left).map((i) => i.text).join(' ')).join('\n'),
    words: items.flatMap((i) => i.text.split(/\s+/).map((t) => ({ text: t, confidence: i.confidence }))),
  };
}
