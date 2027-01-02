// The inpaint area, calculated in the browser: the same rules as
// inpaint_size.py (inpaint_size) and inpaint_merge.py (prepare), for Inpaint
// Area Preview. Only the boxes, no image work. Change both sides together.
//
// A mask here = { alpha: Uint8Array (w * h, 0-255), w, h, level, grey }:
// pixels below `level` count as 0; grey = false: all others count as 1.

const MEGAPIXEL = 1024 * 1024;
const MAX_SIZE = 16384;
const MIN_SIZE = 64;
const FLOOR_LEVEL = 6; // MASK_FLOOR 0.02 in 8-bit steps: 5 / 255 is below, 6 / 255 above
const BLEND_MIN = 0.004; // blend mask values above this belong to the area

// Python's round(): .5 goes to the even neighbour.
function pyRound(v) {
    const f = Math.floor(v);
    const d = v - f;
    return d > 0.5 || (d === 0.5 && f % 2 !== 0) ? f + 1 : f;
}

// Box around all pixels with alpha >= level: { x, y, w, h }, or null if there
// is none. Rows from top and bottom first, then columns only within those rows.
export function maskBox(alpha, w, h, level = 1) {
    const rowHas = (y) => {
        for (let i = y * w, end = i + w; i < end; i++) if (alpha[i] >= level) return true;
        return false;
    };
    let top = 0;
    while (top < h && !rowHas(top)) top++;
    if (top === h) return null;
    let bottom = h - 1;
    while (!rowHas(bottom)) bottom--;
    let left = w, right = -1;
    for (let y = top; y <= bottom; y++) {
        const row = y * w;
        for (let x = 0; x < left; x++) if (alpha[row + x] >= level) { left = x; break; }
        for (let x = w - 1; x > right; x--) if (alpha[row + x] >= level) { right = x; break; }
    }
    return { x: left, y: top, w: right - left + 1, h: bottom - top + 1 };
}

// The painted alpha level from which on the hard mask counts (canvas_node._hard_mask).
export function hardMaskLevel(dropPercent) {
    const drop = Math.min(Math.max(Math.trunc(Number(dropPercent) || 0), 0), 100);
    return Math.max(1, pyRound((drop * 255) / 100));
}

// { x, y, w, h } grown by r px per side, kept inside the image.
function grow(box, r, w, h) {
    const x = Math.max(0, box.x - r);
    const y = Math.max(0, box.y - r);
    return { x, y, w: Math.min(w, box.x + box.w + r) - x, h: Math.min(h, box.y + box.h + r) - y };
}

function union(a, b) {
    if (!a || !b) return a || b;
    const x = Math.min(a.x, b.x);
    const y = Math.min(a.y, b.y);
    return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
}

function contains(outer, inner) {
    return !!outer && outer.x <= inner.x && outer.y <= inner.y
        && outer.x + outer.w >= inner.x + inner.w && outer.y + outer.h >= inner.y + inner.h;
}

// inpaint_size.py: -> { width, height, context } (context null = no mask).
export function sizeFromMask(mask, { megapixels, padding, shrink_large, max_aspect, multiple }) {
    const box = maskBox(mask.alpha, mask.w, mask.h, mask.level);
    const context = box && grow(box, padding, mask.w, mask.h);
    let w = context ? context.w : mask.w;
    let h = context ? context.h : mask.h;
    if (w / h > max_aspect) h = w / max_aspect;
    else if (h / w > max_aspect) w = h / max_aspect;
    const target = megapixels * MEGAPIXEL;
    if (w * h < target || shrink_large) {
        const scale = Math.sqrt(target / (w * h));
        w *= scale;
        h *= scale;
    }
    const up = (v) => Math.min(MAX_SIZE, Math.max(MIN_SIZE, Math.ceil(v / multiple) * multiple));
    return { width: up(w), height: up(h), context };
}

// Box of the soft edge in mode "centered": the painted pixels, blurred
// (inpaint_merge._blur), above BLEND_MIN. Searched from outside inwards on
// each side, so only a few lines are blurred.
function blurredBox(value, box, sigma, w, h) {
    const radius = Math.max(1, Math.ceil(3 * sigma));
    const kernel = [];
    for (let i = -radius; i <= radius; i++) kernel.push(Math.exp(-(i * i) / (2 * sigma * sigma)));
    const sum = kernel.reduce((a, b) => a + b, 0);
    for (let i = 0; i < kernel.length; i++) kernel[i] /= sum;
    const clamp = (v, n) => (v < 0 ? 0 : v >= n ? n - 1 : v); // edge pixels repeated
    const outer = grow(box, radius, w, h);

    // Does column x (row y) of the blurred mask reach BLEND_MIN anywhere?
    const reaches = (at, len, lenAcross, from, to, get) => {
        const line = new Float64Array(len);
        for (let j = 0; j < len; j++) {
            let s = 0;
            for (let k = -radius; k <= radius; k++) s += kernel[k + radius] * get(clamp(at + k, lenAcross), j);
            line[j] = s;
        }
        for (let j = from; j < to; j++) {
            let s = 0;
            for (let k = -radius; k <= radius; k++) s += kernel[k + radius] * line[clamp(j + k, len)];
            if (s > BLEND_MIN) return true;
        }
        return false;
    };
    const column = (x) => reaches(x, h, w, outer.y, outer.y + outer.h, (px, py) => value(px, py));
    const row = (y) => reaches(y, w, h, outer.x, outer.x + outer.w, (py, px) => value(px, py));

    let x1 = outer.x, y1 = outer.y, x2 = outer.x + outer.w, y2 = outer.y + outer.h;
    while (x1 < box.x && !column(x1)) x1++;
    while (x2 > box.x + box.w && !column(x2 - 1)) x2--;
    while (y1 < box.y && !row(y1)) y1++;
    while (y2 > box.y + box.h && !row(y2 - 1)) y2--;
    return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

// inpaint_merge._place
function place(start, size, newSize, limit) {
    if (newSize <= limit) return Math.min(Math.max(start - Math.floor((newSize - size) / 2), 0), limit - newSize);
    return -Math.floor((newSize - limit) / 2);
}

// inpaint_merge.prepare: the area in image pixels { x, y, w, h }. It can stick
// out of the image (x / y negative), where Prepare repeats the edge pixels.
export function inpaintArea(mask, context, { width, height, blend_mode, blend_pixels, grey_paste_back }) {
    const level = Math.max(mask.level, mask.grey ? FLOOR_LEVEL : 1);
    const painted = maskBox(mask.alpha, mask.w, mask.h, level);
    let area = union(painted, context);
    if (painted && blend_pixels > 0 && blend_mode === "outside") {
        area = union(grow(painted, blend_pixels, mask.w, mask.h), context);
    } else if (painted && blend_pixels > 0 && blend_mode === "centered") {
        const sigma = blend_pixels / 4;
        // The blur reaches this far at most: nothing to do if the context has it.
        if (!contains(context, grow(painted, Math.max(1, Math.ceil(3 * sigma)), mask.w, mask.h))) {
            const { alpha, w } = mask;
            const keepGrey = mask.grey && grey_paste_back === "as_mask";
            const value = (x, y) => {
                const a = alpha[y * w + x];
                return a < level ? 0 : keepGrey ? a / 255 : 1;
            };
            area = union(blurredBox(value, painted, sigma, mask.w, mask.h), context);
        }
    }
    area ??= { x: 0, y: 0, w: mask.w, h: mask.h };

    let { w, h } = area;
    if (area.w * height < area.h * width) w = Math.max(area.w, pyRound((area.h * width) / height));
    else h = Math.max(area.h, pyRound((area.w * height) / width));
    return { x: place(area.x, area.w, w, mask.w), y: place(area.y, area.h, h, mask.h), w, h };
}
