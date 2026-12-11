import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mime_for_filename, read_file_capped, read_stream_capped, resolve_upload_file, upload_max_bytes } from '../../src/upload-file.js';

// A real PNG signature plus bytes that are not valid UTF-8, so a text-mode mix-up would corrupt them.
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0x01, 0x80]);

let root: string;
let outside: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'up-root-')));
  outside = await realpath(await mkdtemp(join(tmpdir(), 'up-outside-')));
});
afterEach(async () => {
  delete process.env.WP_MCP_UPLOAD_MAX_BYTES;
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

describe('resolve_upload_file', () => {
  it('accepts a PNG inside the root, absolute or relative, and reports type, name and size', async () => {
    await writeFile(join(root, 'banner.png'), PNG);
    const want = { path: join(root, 'banner.png'), mime_type: 'image/png', filename: 'banner.png', size: PNG.length };
    expect(resolve_upload_file(join(root, 'banner.png'), root)).toEqual(want);
    expect(resolve_upload_file('banner.png', root)).toEqual(want);
  });

  it('matches the extension without regard to case', async () => {
    await writeFile(join(root, 'PHOTO.JPG'), PNG);
    expect(resolve_upload_file('PHOTO.JPG', root).mime_type).toBe('image/jpeg');
  });

  it.each([
    ['a path outside the root', () => join(outside, 'a.png')],
    ['a .. escape', () => join(root, '..', 'a.png')],
  ])('refuses %s without saying whether it exists', async (_name, get) => {
    await writeFile(join(outside, 'a.png'), PNG);
    expect(() => resolve_upload_file(get(), root)).toThrow(/outside the allowed upload root.*WP_MCP_UPLOAD_ROOT/);
    expect(() => resolve_upload_file(join(outside, 'missing.png'), root)).toThrow(/outside the allowed upload root/);
  });

  it('refuses a symlink in the root that points out, and does not name its target', async () => {
    await writeFile(join(outside, 'secret.png'), PNG);
    await symlink(join(outside, 'secret.png'), join(root, 'link.png'));
    const err = (() => {
      try {
        resolve_upload_file('link.png', root);
      } catch (e) {
        return e as Error;
      }
    })();
    expect(err?.message).toMatch(/outside the allowed upload root/);
    expect(err?.message).not.toContain('secret.png');
  });

  it('gives the same error for present and absent files behind a link that points out', async () => {
    await mkdir(join(outside, 'dir'));
    await writeFile(join(outside, 'dir', 'present.png'), PNG);
    await symlink(join(outside, 'dir'), join(root, 'd'));
    const msg = (p: string) => {
      try {
        resolve_upload_file(p, root);
      } catch (e) {
        return (e as Error).message;
      }
    };
    expect(msg('d/present.png')).toMatch(/outside the allowed upload root/);
    expect(msg('d/absent.png')).toBe(msg('d/present.png')!.replace('present', 'absent'));
    expect(msg('d/deeper/absent.png')).toMatch(/outside the allowed upload root/);
  });

  it('gives the outside error for a dangling link that points out, and "does not exist" for one that points in', async () => {
    await symlink(join(outside, 'gone.png'), join(root, 'dangling.png'));
    await symlink(join(root, 'gone.png'), join(root, 'inside.png'));
    expect(() => resolve_upload_file('dangling.png', root)).toThrow(/outside the allowed upload root/);
    expect(() => resolve_upload_file('inside.png', root)).toThrow(/does not exist/);
  });

  it('refuses a hidden file and a file in a hidden directory', async () => {
    await writeFile(join(root, '.secret.png'), PNG);
    await mkdir(join(root, '.aws'));
    await writeFile(join(root, '.aws', 'a.png'), PNG);
    expect(() => resolve_upload_file('.secret.png', root)).toThrow(/hidden/);
    expect(() => resolve_upload_file('.aws/a.png', root)).toThrow(/hidden/);
  });

  it('refuses a directory', async () => {
    await mkdir(join(root, 'pics.png'));
    expect(() => resolve_upload_file('pics.png', root)).toThrow(/is a directory/);
  });

  it('refuses a missing file', () => {
    expect(() => resolve_upload_file('nope.png', root)).toThrow(/does not exist/);
  });

  it('refuses an extension that is not allowed', async () => {
    await writeFile(join(root, 'notes.txt'), 'x');
    await writeFile(join(root, 'noext'), 'x');
    expect(() => resolve_upload_file('notes.txt', root)).toThrow(/not an allowed upload type/);
    expect(() => resolve_upload_file('noext', root)).toThrow(/not an allowed upload type/);
  });

  it('refuses SVG', async () => {
    await writeFile(join(root, 'logo.svg'), '<svg onload="alert(1)"/>');
    expect(() => resolve_upload_file('logo.svg', root)).toThrow(/not an allowed upload type/);
  });

  it('refuses a file over the cap, using stat and the env setting', async () => {
    await writeFile(join(root, 'big.png'), Buffer.alloc(2048));
    process.env.WP_MCP_UPLOAD_MAX_BYTES = '1024';
    expect(() => resolve_upload_file('big.png', root)).toThrow(/upload limit is 1024 bytes.*WP_MCP_UPLOAD_MAX_BYTES/);
    process.env.WP_MCP_UPLOAD_MAX_BYTES = '2048';
    expect(resolve_upload_file('big.png', root).size).toBe(2048);
  });

  it.each([['the filesystem root', () => '/'], ['the home directory', () => homedir()]])('refuses %s as the root', async (_n, get) => {
    expect(() => resolve_upload_file('a.png', get())).toThrow(/too broad.*WP_MCP_UPLOAD_ROOT/);
  });
});

describe('size cap and type helpers', () => {
  it('defaults the cap to 25 MiB and rejects a bad setting', () => {
    expect(upload_max_bytes(undefined)).toBe(26214400);
    expect(upload_max_bytes('100')).toBe(100);
    expect(() => upload_max_bytes('lots')).toThrow(/WP_MCP_UPLOAD_MAX_BYTES/);
    expect(() => upload_max_bytes('0')).toThrow(/WP_MCP_UPLOAD_MAX_BYTES/);
  });

  it('maps every allowed extension and nothing else', () => {
    const want: Record<string, string> = { 'a.png': 'image/png', 'a.jpg': 'image/jpeg', 'a.JPEG': 'image/jpeg', 'a.gif': 'image/gif', 'a.webp': 'image/webp', 'a.avif': 'image/avif', 'a.pdf': 'application/pdf' };
    for (const [name, mime] of Object.entries(want)) expect(mime_for_filename(name)).toBe(mime);
    expect(() => mime_for_filename('a.svg')).toThrow();
    expect(() => mime_for_filename('a.html')).toThrow();
  });

  it('read_file_capped reads an empty file', async () => {
    await writeFile(join(root, 'e.png'), Buffer.alloc(0));
    expect((await read_file_capped(join(root, 'e.png'), 100)).length).toBe(0);
  });

  it('read_file_capped stops at the cap even if the file grew after stat', async () => {
    await writeFile(join(root, 'a.png'), Buffer.alloc(50));
    await expect(read_file_capped(join(root, 'a.png'), 10)).rejects.toThrow(/larger than the upload limit/);
    expect((await read_file_capped(join(root, 'a.png'), 50)).length).toBe(50);
  });

  it('read_stream_capped stops reading once the cap is passed', async () => {
    const body = (n: number) => new Response(Buffer.alloc(n)).body;
    await expect(read_stream_capped(body(50), 10)).rejects.toThrow(/larger than the upload limit/);
    expect((await read_stream_capped(body(50), 50)).length).toBe(50);
  });
});

describe('media_upload with a file source', () => {
  interface Seen { method: string; url: string; headers: IncomingMessage['headers']; body: Buffer }
  let seen: Seen[];
  let close: () => Promise<void>;
  let call: (args: Record<string, unknown>) => Promise<{ isError: boolean; text: string }>;

  // One server and one MCP client for the whole block: config is read once, when src/config.ts is first imported.
  beforeAll(async () => {
    seen = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks) });
        const body = req.method === 'POST' ? { ok: true, data: { id: 42, url: 'http://x/a.png' } } : { ok: true, data: { id: 42 } };
        res.writeHead(req.method === 'POST' ? 201 : 200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;

    // Config is read when src/config.ts is first imported, so set the environment first.
    process.env.WP_BASE_URL = `http://127.0.0.1:${port}`;
    process.env.WP_USERNAME = 'marion';
    process.env.WP_APP_PASSWORD = 'secret-app-password';
    const { create_server } = await import('../../src/server.js');
    const mcp = create_server();
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'unit', version: '0.0.0' });
    await Promise.all([mcp.connect(b), client.connect(a)]);
    call = async (args) => {
      const res = (await client.callTool({ name: 'media_upload', arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
      return { isError: Boolean(res.isError), text: res.content.map((c) => c.text).join('\n') };
    };
    close = async () => {
      await client.close();
      await mcp.close();
      await new Promise<void>((r) => server.close(() => r()));
    };
  });
  afterAll(async () => {
    await close();
  });
  beforeEach(() => {
    seen.length = 0;
    process.env.WP_MCP_UPLOAD_ROOT = root;
  });
  afterEach(() => {
    delete process.env.WP_MCP_UPLOAD_ROOT;
  });

  const parts = async (s: Seen) => new Response(s.body, { headers: { 'content-type': String(s.headers['content-type']) } }).formData();

  it('sends the exact bytes with the file MIME and name, and patches the title with the new id', async () => {
    await writeFile(join(root, 'banner.png'), PNG);
    const res = await call({ source: { type: 'file', path: 'banner.png', filename: 'hero.PNG' }, alt: 'A banner', title: 'Hero banner' });
    expect(res.isError, res.text).toBe(false);
    expect(JSON.parse(res.text)).toMatchObject({ id: 42, url: 'http://x/a.png' });

    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual(['POST /wp-json/agent/v1/media/upload', 'PATCH /wp-json/agent/v1/media/42']);
    const form = await parts(seen[0]);
    const file = form.get('file') as File;
    expect(file.name).toBe('hero.PNG');
    expect(file.type).toBe('image/png');
    expect(Buffer.from(await file.arrayBuffer()).equals(PNG)).toBe(true);
    expect(form.get('alt')).toBe('A banner');
    expect(JSON.parse(seen[1].body.toString())).toEqual({ title: 'Hero banner' });
  });

  const b64 = (buf: Buffer) => buf.toString('base64');

  it('refuses a base64 SVG with nothing sent', async () => {
    const res = await call({ source: { type: 'base64', data: b64(Buffer.from('<svg onload="alert(1)"/>')), mime_type: 'image/svg+xml', filename: 'x.svg' } });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/not an allowed upload type/);
    expect(seen).toEqual([]);
  });

  it('refuses a base64 source whose mime_type does not match its filename', async () => {
    const res = await call({ source: { type: 'base64', data: b64(PNG), mime_type: 'image/svg+xml', filename: 'x.png' } });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/does not match filename/);
    expect(seen).toEqual([]);
  });

  it('refuses oversize base64 data with nothing sent', async () => {
    process.env.WP_MCP_UPLOAD_MAX_BYTES = '10';
    try {
      const res = await call({ source: { type: 'base64', data: b64(Buffer.alloc(100)), mime_type: 'image/png', filename: 'x.png' } });
      expect(res.isError).toBe(true);
      expect(res.text).toMatch(/upload limit is 10 bytes.*WP_MCP_UPLOAD_MAX_BYTES/);
      expect(seen).toEqual([]);
    } finally {
      delete process.env.WP_MCP_UPLOAD_MAX_BYTES;
    }
  });

  it('still uploads a small valid base64 PNG', async () => {
    const res = await call({ source: { type: 'base64', data: b64(PNG), mime_type: 'image/png', filename: 'x.png' } });
    expect(res.isError, res.text).toBe(false);
    expect(seen.map((s) => s.method)).toEqual(['POST']);
  });

  it('refuses the file source on the HTTP transport when WP_MCP_UPLOAD_ROOT is not set', async () => {
    await writeFile(join(root, 'banner.png'), PNG);
    delete process.env.WP_MCP_UPLOAD_ROOT;
    process.env.MCP_TRANSPORT = 'http';
    try {
      const res = await call({ source: { type: 'file', path: join(root, 'banner.png') } });
      expect(res.isError).toBe(true);
      expect(res.text).toMatch(/HTTP transport.*no authentication.*Set WP_MCP_UPLOAD_ROOT/);
      expect(seen).toEqual([]);
      process.env.WP_MCP_UPLOAD_ROOT = root;
      expect((await call({ source: { type: 'file', path: 'banner.png' } })).isError).toBe(false);
    } finally {
      delete process.env.MCP_TRANSPORT;
    }
  });

  it('does not patch when no title is given', async () => {
    await writeFile(join(root, 'banner.png'), PNG);
    const res = await call({ source: { type: 'file', path: 'banner.png' } });
    expect(res.isError, res.text).toBe(false);
    expect(seen.map((s) => s.method)).toEqual(['POST']);
    expect(((await parts(seen[0])).get('file') as File).name).toBe('banner.png');
  });

  it.each([['a leading dot', '.hidden.png'], ['a control character', 'a\x07.png'], ['a newline', 'a\n.png'], ['DEL', 'a\x7f.png'], ['a folder', 'x/a.png']])('refuses a filename with %s', async (_n, filename) => {
    await writeFile(join(root, 'banner.png'), PNG);
    const res = await call({ source: { type: 'file', path: 'banner.png', filename } });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/plain, visible file name/);
    expect(seen).toEqual([]);
  });

  it('refuses a filename of a different type before anything is sent', async () => {
    await writeFile(join(root, 'banner.png'), PNG);
    const res = await call({ source: { type: 'file', path: 'banner.png', filename: 'banner.jpg' } });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/image\/jpeg.*image\/png/);
    expect(seen).toEqual([]);
  });

  it('refuses a file outside the root before anything is sent', async () => {
    await writeFile(join(outside, 'a.png'), PNG);
    const res = await call({ source: { type: 'file', path: join(outside, 'a.png') } });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/outside the allowed upload root/);
    expect(seen).toEqual([]);
  });
});
