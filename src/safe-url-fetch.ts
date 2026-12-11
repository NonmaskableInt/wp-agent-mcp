/**
 * Download for the `url` upload source, guarded so the server cannot be made to fetch an internal address
 * (loopback, private, link-local, ...) and publish what it gets.
 *
 * Why node:http and not fetch(): the address check must apply to the address the socket connects to. A
 * check followed by fetch() would resolve the name twice, and a DNS answer that changes between the two
 * (DNS rebinding) would slip through. node:http/https take a `lookup` function that net.connect calls to
 * get the address it connects to, so the check runs inside that lookup, on the very addresses used. The
 * request still names the original host, so the Host header, TLS SNI and certificate check are unchanged.
 * (fetch() would need an undici Agent for the same hook, and undici is not a dependency.)
 */
import { request as http_request, type IncomingMessage } from 'node:http';
import { request as https_request } from 'node:https';
import { lookup as dns_lookup, type LookupAddress } from 'node:dns';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { Readable } from 'node:stream';
import { posix } from 'node:path';
import { ALLOWED_UPLOAD_TYPES, read_stream_capped, upload_max_bytes } from './upload-file.js';

export const MAX_URL_REDIRECTS = 3;
const TIMEOUT_MS = 30_000;
/** One wall-clock limit over a whole safe_url_fetch call: every redirect hop, the headers and the body. */
export const FETCH_DEADLINE_MS = 60_000;

/** Resolves a host name to every address it has. */
export type Resolver = (host: string) => Promise<LookupAddress[]>;

const system_resolver: Resolver = (host) =>
  new Promise((resolve, reject) => {
    dns_lookup(host, { all: true, verbatim: true }, (err, addresses) => (err ? reject(err) : resolve(addresses)));
  });

const blocked = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], // "this network", includes the unspecified 0.0.0.0
  ['10.0.0.0', 8], // RFC 1918
  ['100.64.0.0', 10], // CGNAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local (cloud metadata lives here)
  ['172.16.0.0', 12], // RFC 1918
  ['192.168.0.0', 16], // RFC 1918
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, includes broadcast
] as const) {
  blocked.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  ['::', 128], // unspecified
  ['::1', 128], // loopback
  ['fc00::', 7], // unique-local
  ['fe80::', 10], // link-local
  ['fec0::', 10], // old site-local
  ['ff00::', 8], // multicast
] as const) {
  blocked.addSubnet(net, prefix, 'ipv6');
}

/** Expands an IPv6 address to its 8 groups (numbers). Returns null if it does not parse. */
function ipv6_groups(address: string): number[] | null {
  let canonical: string;
  try {
    canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1); // dotted tails become hex groups
  } catch {
    return null;
  }
  const [head, tail] = canonical.includes('::') ? canonical.split('::') : [canonical, undefined];
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const fill = tail === undefined ? [] : Array(8 - left.length - right.length).fill('0');
  const groups = [...left, ...fill, ...right].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => g >= 0 && g <= 0xffff) ? groups : null;
}

/**
 * True when an address must not be fetched: loopback, private, link-local, unique-local, unspecified,
 * CGNAT, multicast or reserved, and the same ranges carried inside IPv6 (IPv4-mapped ::ffff:0:0/96,
 * IPv4-compatible ::/96, NAT64 64:ff9b::/96). Anything that does not parse is refused too.
 */
export function is_blocked_address(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return blocked.check(address, 'ipv4');
  if (family !== 6) return true;
  const g = ipv6_groups(address.split('%')[0]);
  if (!g) return true;
  const embeds_v4 =
    (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && (g[5] === 0xffff || g[5] === 0)) ||
    (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0);
  if (embeds_v4) {
    const v4 = `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
    // ::/128 and ::1 are caught below; the rest of ::/96 is the deprecated IPv4-compatible form.
    if (blocked.check(v4, 'ipv4')) return true;
  }
  return blocked.check(address.split('%')[0], 'ipv6');
}

export interface SafeFetchOptions {
  /** Name lookup; tests inject one so no real DNS is used. Default: dns.lookup with all: true. */
  resolve?: Resolver;
  /** TEST ONLY: exact addresses exempt from the block list. The tools never set this. */
  allow_addresses?: readonly string[];
  /** Byte cap. Default: WP_MCP_UPLOAD_MAX_BYTES (25 MiB). */
  max_bytes?: number;
  /** TEST ONLY: whole-call deadline in ms. Default: 60 000. The tools never set this. */
  deadline_ms?: number;
}

export interface FetchedUpload {
  buf: Buffer;
  mime: string;
  filename: string;
  /** The URL the file finally came from, after redirects. */
  url: string;
}

const refused_host = (host: string): Error =>
  new Error(
    `The URL host ${host} is a private, local or reserved address. Only files on public internet addresses can be fetched. ` +
      'For a local file, use the file source instead.',
  );

function check_url(raw: string | URL): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`"${String(raw)}" is not a valid URL.`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`URL scheme "${url.protocol.slice(0, -1)}" is not allowed. Use an http or https URL.`);
  }
  if (url.username || url.password) {
    throw new Error('The URL contains a user name or password. Remove them; only public files can be fetched.');
  }
  return url;
}

/** A net.connect lookup that refuses the connection if ANY address of the host is blocked. */
function guarded_lookup(resolve: Resolver, allow: ReadonlySet<string>): LookupFunction {
  const check = async (hostname: string, family: number | undefined): Promise<LookupAddress[]> => {
    const addresses = await resolve(hostname);
    if (addresses.length === 0) throw new Error(`The URL host ${hostname} has no address.`);
    if (addresses.some((a) => !allow.has(a.address) && is_blocked_address(a.address))) throw refused_host(hostname);
    const wanted = family === 4 || family === 6 ? addresses.filter((a) => a.family === family) : addresses;
    if (wanted.length === 0) throw new Error(`The URL host ${hostname} has no IPv${family} address.`);
    return wanted;
  };
  return (hostname, options, callback) => {
    check(hostname, options.family as number | undefined).then(
      (wanted) => (options.all ? callback(null, wanted) : callback(null, wanted[0].address, wanted[0].family)),
      (err: Error) => callback(err as NodeJS.ErrnoException, ''),
    );
  };
}

interface Destroyable {
  destroy(error?: Error): unknown;
}

/** One request, no redirect following. Resolves with the response head; the body is left unread. */
function get_once(url: URL, lookup: LookupFunction, track: (r: Destroyable) => void): Promise<IncomingMessage> {
  const send = url.protocol === 'https:' ? https_request : http_request;
  return new Promise((resolve, reject) => {
    const req = send(url, {
      method: 'GET',
      lookup,
      agent: false, // a fresh socket each time: never reuse one opened without this lookup
      headers: { accept: Object.values(ALLOWED_UPLOAD_TYPES).join(', '), 'user-agent': 'wp-agent-mcp' },
      timeout: TIMEOUT_MS,
    });
    track(req);
    req.on('response', (res) => {
      track(res);
      resolve(res);
    });
    req.on('timeout', () => req.destroy(new Error(`${url.host} did not answer within ${TIMEOUT_MS / 1000} seconds.`)));
    req.on('error', reject);
    req.end();
  });
}

const EXT_FOR_MIME: Record<string, string> = {};
for (const [ext, mime] of Object.entries(ALLOWED_UPLOAD_TYPES)) EXT_FOR_MIME[mime] ??= ext;

function extension_of(url: URL): string {
  return posix.extname(url.pathname).slice(1).toLowerCase();
}

/** The upload file name: the last URL path segment, with the extension of `mime` added if it does not match. */
function filename_for(url: URL, mime: string): string {
  let name = '';
  try {
    name = decodeURIComponent(posix.basename(url.pathname));
  } catch {
    name = posix.basename(url.pathname);
  }
  name = name.replace(/[\\/\x00-\x1f\x7f]/g, '').replace(/^\.+/, '').trim();
  if (!name) name = 'upload';
  const ext = posix.extname(name).slice(1).toLowerCase();
  return ALLOWED_UPLOAD_TYPES[ext] === mime ? name : `${name}.${EXT_FOR_MIME[mime]}`;
}

/**
 * Downloads a file for upload. Only http/https; every address of every host (the first and each redirect
 * target) must be public; at most MAX_URL_REDIRECTS redirects; the body may not pass the size cap; and
 * the type must be on the upload allowlist (from Content-Type, or from the URL extension when the type
 * is missing or application/octet-stream).
 */
export async function safe_url_fetch(raw_url: string, options: SafeFetchOptions = {}): Promise<FetchedUpload> {
  const deadline_ms = options.deadline_ms ?? FETCH_DEADLINE_MS;
  const deadline_error = new Error(
    `The download took longer than ${deadline_ms / 1000} s and was stopped. Use a faster source or a smaller file.`,
  );
  let active: Destroyable | null = null;
  let expired = false;
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      active?.destroy();
      reject(deadline_error);
    }, deadline_ms);
  });
  try {
    return await Promise.race([
      fetch_within(raw_url, options, (r) => (active = r), () => expired),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function fetch_within(
  raw_url: string,
  options: SafeFetchOptions,
  track: (r: Destroyable) => void,
  is_expired: () => boolean,
): Promise<FetchedUpload> {
  const max = options.max_bytes ?? upload_max_bytes();
  const allow = new Set(options.allow_addresses ?? []);
  const lookup = guarded_lookup(options.resolve ?? system_resolver, allow);

  let url = check_url(raw_url);
  for (let hop = 0; ; hop++) {
    // An IP-literal host skips lookup in net.connect, so it is checked here.
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (isIP(host) && !allow.has(host) && is_blocked_address(host)) throw refused_host(url.hostname);

    if (is_expired()) throw new Error('The download deadline passed.');
    const res = await get_once(url, lookup, track);
    if (is_expired()) {
      res.destroy();
      throw new Error('The download deadline passed.');
    }
    const status = res.statusCode ?? 0;
    if (status >= 300 && status < 400 && status !== 304 && res.headers.location) {
      res.resume();
      if (hop >= MAX_URL_REDIRECTS) {
        throw new Error(`${raw_url} redirects more than ${MAX_URL_REDIRECTS} times. Give the final URL of the file.`);
      }
      url = check_url(new URL(res.headers.location, url));
      continue;
    }
    if (status < 200 || status >= 300) {
      res.resume();
      throw new Error(`Failed to fetch ${url.href}: HTTP ${status}. Check that the URL is public and correct.`);
    }

    const declared = res.headers['content-length'];
    if (declared !== undefined && Number(declared) > max) {
      res.destroy();
      throw new Error(`${url.href} is ${declared} bytes; the upload limit is ${max} bytes. Use a smaller file, or raise WP_MCP_UPLOAD_MAX_BYTES.`);
    }

    let mime = (res.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (mime === '' || mime === 'application/octet-stream') mime = ALLOWED_UPLOAD_TYPES[extension_of(url)] ?? '';
    if (!Object.values(ALLOWED_UPLOAD_TYPES).includes(mime)) {
      res.destroy();
      throw new Error(
        `${url.href} is type "${mime || 'unknown'}", which is not an allowed upload type. ` +
          `Allowed: ${Object.keys(ALLOWED_UPLOAD_TYPES).join(', ')} (SVG is refused).`,
      );
    }

    const buf = await read_stream_capped(Readable.toWeb(res) as ReadableStream<Uint8Array>, max);
    return { buf, mime, filename: filename_for(url, mime), url: url.href };
  }
}
