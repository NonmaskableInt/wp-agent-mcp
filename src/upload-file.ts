import { open } from 'node:fs/promises';
import { statSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { confine_path } from './confine.js';

/** Extension (lower case, no dot) to MIME type. SVG is left out on purpose: it can carry script. */
export const ALLOWED_UPLOAD_TYPES: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  pdf: 'application/pdf',
};

export const DEFAULT_UPLOAD_MAX_BYTES = 26214400; // 25 MiB

const allowed_list = (): string => Object.keys(ALLOWED_UPLOAD_TYPES).join(', ');

/** The size cap in bytes: WP_MCP_UPLOAD_MAX_BYTES, or 25 MiB when unset. Applies to every upload source: file, url and base64. */
export function upload_max_bytes(setting: string | undefined = process.env.WP_MCP_UPLOAD_MAX_BYTES): number {
  if (setting === undefined || setting.trim() === '') return DEFAULT_UPLOAD_MAX_BYTES;
  const n = Number(setting.trim());
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error(`WP_MCP_UPLOAD_MAX_BYTES must be a whole number of bytes above zero, not "${setting}". Fix or remove it.`);
  }
  return n;
}

/** The MIME type for a file name, from its extension (case-insensitive). Throws when the type is not allowed. */
export function mime_for_filename(filename: string): string {
  const ext = extname(filename).slice(1).toLowerCase();
  const mime = ALLOWED_UPLOAD_TYPES[ext];
  if (!mime) {
    throw new Error(`"${filename}" is not an allowed upload type. Allowed extensions: ${allowed_list()}.`);
  }
  return mime;
}

export interface UploadFile {
  path: string;
  mime_type: string;
  filename: string;
  size: number;
}

/**
 * Checks a local file the agent wants to upload and returns what is needed to send it. The path must be
 * inside WP_MCP_UPLOAD_ROOT (default: the working directory), a regular file, not hidden, within the size
 * cap (checked with stat, before any read) and of an allowed type.
 */
export function resolve_upload_file(
  path: string,
  root_setting: string | undefined = process.env.WP_MCP_UPLOAD_ROOT,
): UploadFile {
  const target = confine_path(path, root_setting, {
    env_name: 'WP_MCP_UPLOAD_ROOT',
    kind: 'file',
    holds: 'the directory that holds the files you want to upload',
  });
  const st = statSync(target);
  if (st.isDirectory()) throw new Error(`${path} is a directory. Give the path of one file.`);
  if (!st.isFile()) throw new Error(`${path} is not a regular file. Only regular files can be uploaded.`);
  const max = upload_max_bytes();
  if (st.size > max) {
    throw new Error(`${path} is ${st.size} bytes; the upload limit is ${max} bytes. Use a smaller file, or raise WP_MCP_UPLOAD_MAX_BYTES.`);
  }
  const filename = basename(target);
  return { path: target, mime_type: mime_for_filename(filename), filename, size: st.size };
}

/** Reads a file, and stops with an error if it holds more than `max` bytes (it may have grown since stat). */
export async function read_file_capped(path: string, max: number = upload_max_bytes()): Promise<Buffer> {
  const handle = await open(path, 'r');
  try {
    // Size the buffer from the file, not the cap: 20 batched uploads must not hold 20 x 25 MiB.
    // One spare byte lets a file that grew past its stat size still be seen, up to max + 1.
    const { size } = await handle.stat();
    let buf = Buffer.alloc(Math.min(size, max) + 1);
    let total = 0;
    while (total <= max) {
      if (total === buf.length) {
        const bigger = Buffer.alloc(Math.min(buf.length * 2, max + 1));
        buf.copy(bigger, 0, 0, total);
        buf = bigger;
      }
      const { bytesRead } = await handle.read(buf, total, buf.length - total, null);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > max) throw new Error(`The file is larger than the upload limit of ${max} bytes. Use a smaller file, or raise WP_MCP_UPLOAD_MAX_BYTES.`);
    return buf.subarray(0, total);
  } finally {
    await handle.close();
  }
}

/** Reads a response body, and stops early with an error as soon as it passes `max` bytes. */
export async function read_stream_capped(
  body: ReadableStream<Uint8Array> | null,
  max: number = upload_max_bytes(),
): Promise<Buffer> {
  if (!body) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) throw new Error(`The download is larger than the upload limit of ${max} bytes. Use a smaller file, or raise WP_MCP_UPLOAD_MAX_BYTES.`);
      chunks.push(value);
    }
  } catch (err) {
    await reader.cancel().catch(() => undefined);
    throw err;
  }
  return Buffer.concat(chunks);
}
