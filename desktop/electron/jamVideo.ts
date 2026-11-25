/**
 * Reads, from a Jam's video frames, the values the recorded events don't carry -- typically the option picked
 * in a select2, which Jam logs as a bare click on the widget. Everything runs locally: frames come from Jam's
 * MCP `getFrames`, OCR is tesseract.js, cropping is Electron's nativeImage. No AI involved.
 *
 * Two ways to find the value in the frame taken right after the choice:
 *  - the event has click coordinates: OCR a band around that point (the select2 box shows the chosen text);
 *  - no coordinates: OCR the whole frame before and after, and take the text that appeared in between.
 */
import { nativeImage, type NativeImage } from 'electron';
import { createWorker, type Worker } from 'tesseract.js';

export type FrameFetcher = (atMs: number) => Promise<unknown>;

/* ------------------------------------------------------------------ frame decoding */

const IMAGE_URL_RE = /https?:\/\/[^\s"'<>)]+/;

async function bufferFromAny(v: unknown): Promise<Buffer | null> {
  if (!v) return null;
  if (typeof v === 'string') {
    const s = v.trim();
    const dataUri = /^data:image\/\w+;base64,(.+)$/s.exec(s);
    if (dataUri) return Buffer.from(dataUri[1], 'base64');
    if (/^[A-Za-z0-9+/=\r\n]{200,}$/.test(s)) return Buffer.from(s, 'base64');
    const url = IMAGE_URL_RE.exec(s)?.[0];
    if (url) {
      const res = await fetch(url);
      return res.ok ? Buffer.from(await res.arrayBuffer()) : null;
    }
    try {
      return bufferFromAny(JSON.parse(s));
    } catch {
      return null;
    }
  }
  if (Array.isArray(v)) {
    for (const item of v) {
      const b = await bufferFromAny(item);
      if (b) return b;
    }
    return null;
  }
  if (typeof v === 'object') {
    const o = v as Record<string, any>;
    if (o.type === 'image' && typeof o.data === 'string') return Buffer.from(o.data, 'base64');
    if (o.resource?.blob) return Buffer.from(o.resource.blob, 'base64');
    for (const key of ['content', 'frames', 'images', 'data', 'base64', 'image', 'url', 'src', 'frame', 'structuredContent']) {
      if (key in o) {
        const b = await bufferFromAny(o[key]);
        if (b) return b;
      }
    }
  }
  return null;
}

export async function frameImage(raw: unknown): Promise<NativeImage | null> {
  const buf = await bufferFromAny(raw);
  if (!buf) return null;
  const img = nativeImage.createFromBuffer(buf);
  return img.isEmpty() ? null : img;
}

/* ------------------------------------------------------------------ OCR */

let workerPromise: Promise<Worker> | null = null;
const worker = (): Promise<Worker> => (workerPromise ??= createWorker(['ita', 'eng']));

export async function disposeOcr(): Promise<void> {
  const w = workerPromise;
  workerPromise = null;
  if (w) await (await w).terminate().catch(() => {});
}

async function ocrLines(img: NativeImage): Promise<string[]> {
  // Small UI text reads far better upscaled.
  const { width } = img.getSize();
  const big = width < 1200 ? img.resize({ width: width * 2, quality: 'best' }) : img;
  const { data } = await (await worker()).recognize(big.toPNG());
  return data.text
    .split(/\r?\n/)
    .map(cleanLine)
    .filter((l) => l.length >= 2);
}

/** Strips the select2 decorations OCR picks up: the clear "×", the arrow, stray punctuation at the edges. */
function cleanLine(l: string): string {
  // OCR'd icons come out as short symbol soup ("à-%4"): drop such tokens at either end.
  const junk = (t: string): boolean => t.length <= 5 && /[^\p{L}\p{N}.,'&()/-]/u.test(t);
  const tokens = l.trim().split(/\s+/);
  while (tokens.length && junk(tokens[tokens.length - 1])) tokens.pop();
  while (tokens.length && junk(tokens[0])) tokens.shift();
  return tokens
    .join(' ')
    .replace(/[×✕✖▾▼⌄˅]/g, ' ')
    .replace(/^\s*[xX]\s+/, '')
    .replace(/\s+[xXvV]\s*$/, '')
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}).]+$/gu, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

const PLACEHOLDER_RE = /^(seleziona|select|scegli|choose|cerca|search|--|nessun|none|tutti|all)\b/i;
const norm = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/* ------------------------------------------------------------------ value reading */

export interface VideoPoint {
  x: number;
  y: number;
  /** Width of the page viewport the coordinates refer to, when the Jam carries it. */
  viewportWidth?: number;
}

/**
 * Text chosen in the control the user clicked at `clickMs`, as shown in the frame at `afterMs`
 * (just before the user's next action, when the dropdown has closed again). null when it can't be read reliably.
 */
export async function readChosenValue(frames: FrameFetcher, clickMs: number, afterMs: number, point?: VideoPoint): Promise<string | null> {
  const after = await frameImage(await frames(afterMs));
  if (!after) return null;
  if (point) {
    const { width, height } = after.getSize();
    const scale = point.viewportWidth ? width / point.viewportWidth : 1;
    const cx = point.x * scale;
    const cy = point.y * scale;
    if (cx >= 0 && cy >= 0 && cx < width && cy < height) {
      // A band from a bit left of the click to the right: select2 shows the chosen text left-aligned in its box.
      const bandH = Math.round(44 * scale);
      const x = Math.max(0, Math.round(cx - 320 * scale));
      const y = Math.max(0, Math.round(cy - bandH / 2));
      const crop = after.crop({ x, y, width: Math.min(width - x, Math.round(640 * scale)), height: Math.min(height - y, bandH) });
      const line = (await ocrLines(crop)).find((l) => !PLACEHOLDER_RE.test(l));
      if (line) return line;
    }
  }
  // No usable coordinates: what text appeared between the click and the next action?
  const before = await frameImage(await frames(Math.max(0, clickMs - 150)));
  if (!before) return null;
  const seen = new Set((await ocrLines(before)).map(norm));
  const appeared = (await ocrLines(after)).filter((l) => !seen.has(norm(l)) && !PLACEHOLDER_RE.test(l));
  // More than a couple of new lines = the dropdown was still open (its whole list): not a single choice.
  return appeared.length >= 1 && appeared.length <= 2 ? appeared[0] : null;
}
