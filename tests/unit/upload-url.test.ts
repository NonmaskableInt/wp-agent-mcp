import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { LookupAddress } from 'node:dns';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { is_blocked_address, safe_url_fetch, type Resolver } from '../../src/safe-url-fetch.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);

/** A resolver from a fixed table; any other name fails, so no real DNS is ever used. */
function table(map: Record<string, string[]>): Resolver & { calls: string[] } {
  const calls: string[] = [];
  const fn = async (host: string): Promise<LookupAddress[]> => {
    calls.push(host);
    const list = map[host];
    if (!list) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
    return list.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  };
  return Object.assign(fn, { calls });
}

describe('is_blocked_address', () => {
  it.each([
    ['127.0.0.1', 'loopback'],
    ['127.255.255.254', 'loopback'],
    ['10.0.0.1', 'RFC 1918'],
    ['172.16.0.1', 'RFC 1918'],
    ['172.31.255.255', 'RFC 1918'],
    ['192.168.1.1', 'RFC 1918'],
    ['169.254.169.254', 'link-local (metadata)'],
    ['100.64.0.1', 'CGNAT'],
    ['100.127.255.255', 'CGNAT'],
    ['0.0.0.0', 'unspecified'],
    ['::', 'unspecified v6'],
    ['::1', 'loopback v6'],
    ['fe80::1', 'link-local v6'],
    ['febf::1', 'link-local v6 top'],
    ['fc00::1', 'unique-local'],
    ['fdff:ffff::1', 'unique-local'],
    ['::ffff:127.0.0.1', 'mapped loopback'],
    ['::ffff:7f00:1', 'mapped loopback, hex'],
    ['::ffff:10.1.2.3', 'mapped private'],
    ['::ffff:169.254.169.254', 'mapped link-local'],
    ['::ffff:100.64.0.1', 'mapped CGNAT'],
    ['::ffff:0.0.0.0', 'mapped unspecified'],
    ['::127.0.0.1', 'IPv4-compatible loopback'],
    ['64:ff9b::10.0.0.1', 'NAT64 private'],
    ['224.0.0.1', 'multicast'],
    ['255.255.255.255', 'broadcast'],
    ['not-an-ip', 'garbage'],
  ])('refuses %s (%s)', (address) => {
    expect(is_blocked_address(address)).toBe(true);
  });

  it.each(['93.184.216.34', '8.8.8.8', '172.32.0.1', '100.128.0.1', '2606:2800:220:1::1', '::ffff:8.8.8.8'])('allows %s', (address) => {
    expect(is_blocked_address(address)).toBe(false);
  });
});

describe('safe_url_fetch refusals before any connection', () => {
  it.each(['file:///etc/passwd', 'ftp://example.com/a.png', 'gopher://example.com/', 'data:image/png;base64,AA=='])(
    'refuses the scheme of %s',
    async (url) => {
      await expect(safe_url_fetch(url, { resolve: table({}) })).rejects.toThrow(/scheme .* is not allowed/);
    },
  );

  it.each([
    'http://127.0.0.1/a.png',
    'http://2130706433/a.png', // 127.0.0.1 as one number
    'http://0x7f.1/a.png',
    'http://[::1]/a.png',
    'http://[::ffff:127.0.0.1]/a.png',
    'http://169.254.169.254/latest/meta-data',
    'http://10.0.0.5/a.png',
    'http://[fd00::1]/a.png',
    'http://0.0.0.0/a.png',
  ])('refuses the IP-literal host of %s', async (url) => {
    await expect(safe_url_fetch(url, { resolve: table({}) })).rejects.toThrow(/private, local or reserved/);
  });

  it.each([
    ['loopback', ['127.0.0.1']],
    ['RFC 1918', ['192.168.0.10']],
    ['link-local', ['169.254.169.254']],
    ['CGNAT', ['100.64.1.1']],
    ['unspecified', ['0.0.0.0']],
    ['v6 loopback', ['::1']],
    ['v6 link-local', ['fe80::1']],
    ['unique-local', ['fc00::5']],
    ['mapped private', ['::ffff:10.0.0.1']],
    ['one bad among good', ['93.184.216.34', '10.0.0.1']],
  ])('refuses a name that resolves to %s', async (_label, addresses) => {
    const resolve = table({ 'media.example': addresses });
    await expect(safe_url_fetch('http://media.example/a.png', { resolve })).rejects.toThrow(/media\.example is a private, local or reserved/);
    expect(resolve.calls).toContain('media.example');
  });

  it('refuses credentials in the URL', async () => {
    await expect(safe_url_fetch('http://u:p@media.example/a.png', { resolve: table({}) })).rejects.toThrow(/user name or password/);
  });
});

describe('safe_url_fetch against a local server', () => {
  let server: Server;
  let base: string;
  const allow = { allow_addresses: ['127.0.0.1'] };
  const resolve = table({ 'files.test': ['127.0.0.1'], 'evil.test': ['10.0.0.1'] });

  beforeAll(async () => {
    server = createServer((req, res) => {
      const port = (server.address() as AddressInfo).port;
      const path = req.url ?? '/';
      if (path === '/a.png') {
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': PNG.length });
        res.end(PNG);
      } else if (path === '/noext') {
        res.writeHead(200, { 'Content-Type': 'image/png; charset=binary' });
        res.end(PNG);
      } else if (path === '/octet.png') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(PNG);
      } else if (path === '/octet') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(PNG);
      } else if (path === '/svg.png') {
        res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
        res.end('<svg/>');
      } else if (path === '/big-header') {
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': '1000' });
        res.end(Buffer.alloc(1000));
      } else if (path === '/big-body') {
        res.writeHead(200, { 'Content-Type': 'image/png' }); // chunked: no Content-Length
        for (let i = 0; i < 10; i++) res.write(Buffer.alloc(50));
        res.end();
      } else if (path === '/to-private') {
        res.writeHead(302, { Location: 'http://evil.test/a.png' });
        res.end();
      } else if (path === '/to-private-ip') {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data' });
        res.end();
      } else if (path === '/to-file') {
        res.writeHead(302, { Location: 'file:///etc/passwd' });
        res.end();
      } else if (path.startsWith('/hop/')) {
        const n = Number(path.slice(5));
        res.writeHead(302, { Location: n === 0 ? '/a.png' : `http://files.test:${port}/hop/${n - 1}` });
        res.end();
      } else if (path === '/slow') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        const t = setInterval(() => res.write('x'), 200);
        res.on('close', () => clearInterval(t));
      } else if (path === '/missing.png') {
        res.writeHead(404);
        res.end();
      } else {
        res.writeHead(500);
        res.end();
      }
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://files.test:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('refuses the local server without the test-only allowance', async () => {
    await expect(safe_url_fetch(`${base}/a.png`, { resolve })).rejects.toThrow(/private, local or reserved/);
  });

  it('downloads an allowed file', async () => {
    const got = await safe_url_fetch(`${base}/a.png`, { resolve, ...allow });
    expect(got.buf.equals(PNG)).toBe(true);
    expect(got.mime).toBe('image/png');
    expect(got.filename).toBe('a.png');
  });

  it('adds the extension when the URL path has none', async () => {
    const got = await safe_url_fetch(`${base}/noext`, { resolve, ...allow });
    expect(got.mime).toBe('image/png');
    expect(got.filename).toBe('noext.png');
  });

  it('takes the type from the URL extension when the server says octet-stream', async () => {
    const got = await safe_url_fetch(`${base}/octet.png`, { resolve, ...allow });
    expect(got.mime).toBe('image/png');
  });

  it('refuses octet-stream with no allowed extension', async () => {
    await expect(safe_url_fetch(`${base}/octet`, { resolve, ...allow })).rejects.toThrow(/not an allowed upload type/);
  });

  it('refuses a type not on the allowlist, whatever the extension', async () => {
    await expect(safe_url_fetch(`${base}/svg.png`, { resolve, ...allow })).rejects.toThrow(/image\/svg\+xml.*not an allowed upload type/);
  });

  it('refuses a file too large by Content-Length', async () => {
    await expect(safe_url_fetch(`${base}/big-header`, { resolve, ...allow, max_bytes: 100 })).rejects.toThrow(/1000 bytes; the upload limit is 100/);
  });

  it('stops reading a body that passes the cap', async () => {
    await expect(safe_url_fetch(`${base}/big-body`, { resolve, ...allow, max_bytes: 100 })).rejects.toThrow(/larger than the upload limit of 100/);
  });

  it('refuses a redirect to a name with a private address', async () => {
    await expect(safe_url_fetch(`${base}/to-private`, { resolve, ...allow })).rejects.toThrow(/evil\.test is a private, local or reserved/);
  });

  it('refuses a redirect to a private IP literal', async () => {
    await expect(safe_url_fetch(`${base}/to-private-ip`, { resolve, ...allow })).rejects.toThrow(/169\.254\.169\.254 is a private, local or reserved/);
  });

  it('refuses a redirect to a file: URL', async () => {
    await expect(safe_url_fetch(`${base}/to-file`, { resolve, ...allow })).rejects.toThrow(/scheme "file" is not allowed/);
  });

  it('follows 3 redirects', async () => {
    const got = await safe_url_fetch(`${base}/hop/2`, { resolve, ...allow }); // hop/2 -> hop/1 -> hop/0 -> a.png
    expect(got.buf.equals(PNG)).toBe(true);
    expect(got.url).toBe(`${base}/a.png`);
  });

  it('refuses a 4th redirect', async () => {
    await expect(safe_url_fetch(`${base}/hop/3`, { resolve, ...allow })).rejects.toThrow(/redirects more than 3 times/);
  });

  it('stops a download that is too slow, at the whole-call deadline', async () => {
    const started = Date.now();
    await expect(safe_url_fetch(`${base}/slow`, { resolve, ...allow, deadline_ms: 700 })).rejects.toThrow(/took longer than 0\.7 s/);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('reports an HTTP error', async () => {
    await expect(safe_url_fetch(`${base}/missing.png`, { resolve, ...allow })).rejects.toThrow(/HTTP 404/);
  });

  it('checks the address the socket connects to, on every connection', async () => {
    // A name that answers public first and private next (DNS rebinding) is refused on the second answer.
    let n = 0;
    const flip: Resolver = async () => [{ address: n++ === 0 ? '127.0.0.1' : '10.0.0.1', family: 4 }];
    await expect(safe_url_fetch(`${base}/hop/0`, { resolve: flip, ...allow })).rejects.toThrow(/private, local or reserved/);
    expect(n).toBe(2);
  });
});

describe('media_upload url source', () => {
  it('refuses an internal URL through the tool', async () => {
    process.env.WP_BASE_URL = 'http://127.0.0.1:9';
    process.env.WP_USERNAME = 'marion';
    process.env.WP_APP_PASSWORD = 'secret-app-password';
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const { create_server } = await import('../../src/server.js');
    const mcp = create_server();
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'unit', version: '0.0.0' });
    await Promise.all([mcp.connect(b), client.connect(a)]);
    const res = (await client.callTool({
      name: 'media_upload',
      arguments: { source: { type: 'url', url: 'http://169.254.169.254/latest/meta-data' } },
    })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(res.isError).toBe(true);
    expect(res.content.map((c) => c.text).join('\n')).toMatch(/private, local or reserved/);
  });
});
