/**
 * Text measurement for the purchase order's page plan (po-layout.ts).
 *
 * The printed PO is paginated on the server, before any browser lays it out (the preview, the
 * browser print and the PDF all use the one plan, and the print document may not run scripts). So
 * the height of every row is worked out here from the width of its text in the print font.
 *
 * The widths are Segoe UI's advance widths (thousandths of an em) for the printable ASCII characters
 * U+0020..U+007E, as measured in the bundled Chromium at weights 400, 600, 700 and 800. Any other
 * character counts as a full em, more than any of them takes. Lines are broken at spaces only (a
 * browser may also break after a hyphen or a slash, which only packs the text tighter), and a word
 * longer than a line is broken anywhere (overflow-wrap: anywhere), so a count is never lower than
 * the browser's.
 */

export type FontWeight = 400 | 600 | 700 | 800;

/* eslint-disable max-len */
const WIDTHS: Readonly<Record<FontWeight, readonly number[]>> = {
  400: [274, 285, 393, 591, 540, 819, 801, 230, 302, 302, 417, 685, 217, 400, 217, 390, 540, 540, 540, 540, 540, 540, 540, 540, 540, 540, 217, 217, 685, 685, 685, 449, 956, 646, 574, 620, 702, 506, 489, 687, 710, 267, 357, 581, 471, 898, 749, 754, 561, 754, 599, 532, 524, 688, 622, 935, 590, 553, 571, 302, 379, 302, 685, 416, 269, 509, 588, 462, 589, 523, 313, 589, 566, 243, 243, 498, 243, 862, 566, 586, 588, 589, 348, 425, 339, 566, 480, 723, 459, 484, 453, 302, 240, 302, 685],
  600: [275, 304, 438, 592, 556, 841, 716, 259, 333, 333, 435, 695, 242, 402, 242, 414, 556, 556, 556, 556, 577, 556, 559, 537, 556, 559, 242, 242, 695, 695, 695, 444, 955, 672, 605, 622, 718, 518, 503, 698, 736, 292, 397, 611, 489, 925, 768, 756, 585, 756, 623, 545, 552, 704, 642, 966, 620, 578, 587, 333, 405, 333, 695, 416, 289, 522, 603, 471, 603, 532, 345, 603, 583, 262, 262, 525, 262, 886, 584, 598, 603, 603, 377, 432, 362, 584, 508, 757, 501, 509, 465, 333, 279, 333, 695],
  700: [276, 328, 494, 593, 576, 868, 850, 293, 370, 370, 456, 708, 271, 405, 271, 444, 576, 576, 576, 576, 576, 576, 576, 576, 576, 576, 271, 271, 708, 708, 708, 438, 955, 704, 642, 625, 738, 533, 521, 711, 767, 317, 446, 649, 512, 958, 791, 759, 615, 759, 653, 561, 586, 724, 667, 1005, 656, 607, 607, 370, 437, 370, 708, 416, 314, 539, 621, 480, 620, 542, 384, 620, 603, 285, 285, 560, 285, 917, 605, 612, 621, 620, 404, 440, 390, 605, 542, 798, 553, 539, 480, 370, 327, 370, 708],
  800: [278, 367, 581, 600, 600, 898, 739, 345, 421, 421, 484, 715, 320, 408, 320, 482, 600, 600, 600, 600, 621, 600, 600, 600, 600, 600, 320, 320, 715, 715, 715, 423, 950, 750, 691, 630, 759, 552, 542, 728, 803, 349, 512, 690, 542, 987, 813, 766, 656, 766, 683, 572, 637, 741, 703, 1054, 703, 650, 642, 421, 482, 421, 715, 416, 348, 562, 643, 496, 643, 561, 432, 643, 618, 309, 309, 593, 309, 951, 626, 634, 643, 643, 437, 483, 417, 626, 588, 846, 622, 575, 509, 421, 398, 421, 715],
};
/* eslint-enable max-len */

/** Any character outside printable ASCII: a full em, wider than every character measured above. */
const OTHER_EM = 1000;

/** The width in px of `text` on one line, in Segoe UI at `fontPx` and `weight`. */
export function textWidth(text: string, fontPx: number, weight: FontWeight): number {
  const table = WIDTHS[weight];
  let units = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    units += c >= 32 && c <= 126 ? table[c - 32]! : c === 0xa0 ? table[0]! : OTHER_EM;
  }
  return (units * fontPx) / 1000;
}

export interface WrapOptions {
  /** white-space: pre-line: the text's own line breaks are kept (otherwise they count as spaces). */
  preLine?: boolean;
  /** text-transform: uppercase. */
  upper?: boolean;
  /** Width already taken on the first line (a bold label printed before the text). */
  firstLineIndent?: number;
}

/**
 * The number of lines `text` takes in a box `width` px wide: 0 for blank text. Spaces collapse;
 * lines break at spaces; a word wider than the box goes to a line of its own and is broken there.
 */
export function wrappedLineCount(text: string | null | undefined, width: number, fontPx: number, weight: FontWeight, opts: WrapOptions = {}): number {
  if (text == null || !/\S/.test(text)) return 0;
  const source = opts.upper ? text.toUpperCase() : text;
  const paragraphs = opts.preLine ? source.split(/\r\n|\r|\n/) : [source];
  const space = textWidth(' ', fontPx, weight);
  let lines = 0;
  paragraphs.forEach((para, pi) => {
    const words = para.split(/\s+/).filter((w) => w.length > 0);
    let lineW = pi === 0 ? Math.min(opts.firstLineIndent ?? 0, width) : 0;
    let count = 1;
    for (const word of words) {
      const w = textWidth(word, fontPx, weight);
      const gap = lineW > 0 ? space : 0;
      if (lineW + gap + w <= width) {
        lineW += gap + w;
        continue;
      }
      if (lineW > 0) {
        count += 1;
        lineW = 0;
      }
      if (w <= width) {
        lineW = w;
        continue;
      }
      for (const ch of word) {
        const cw = textWidth(ch, fontPx, weight);
        if (lineW > 0 && lineW + cw > width) {
          count += 1;
          lineW = 0;
        }
        lineW += cw;
      }
    }
    lines += count;
  });
  return lines;
}
