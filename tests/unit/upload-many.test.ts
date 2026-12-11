import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0x01, 0x80]);

describe('media_upload_many', () => {
  let root: string;
  let seen: Array<{ method: string; url: string }>;
  let next_id: number;
  let fail_patch_for: number | null;
  let close: () => Promise<void>;
  let call: (args: Record<string, unknown>) => Promise<{ isError: boolean; text: string }>;

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'many-root-')));
    process.env.WP_MCP_UPLOAD_ROOT = root;
    await writeFile(join(root, 'a.png'), PNG);
    await writeFile(join(root, 'b.png'), PNG);
    await writeFile(join(root, 'c.png'), PNG);
    await writeFile(join(root, 'bad.svg'), '<svg/>');
    seen = [];
    const server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        seen.push({ method: req.method ?? '', url: req.url ?? '' });
        const fail = req.method === 'PATCH' && fail_patch_for !== null && req.url?.includes(`/${fail_patch_for}`);
        res.writeHead(fail ? 500 : 200, { 'Content-Type': 'application/json' });
        if (req.method === 'POST') {
          const id = next_id++;
          res.end(JSON.stringify({ ok: true, data: { id, url: `http://x/${id}.png` } }));
        } else if (fail) {
          res.end(JSON.stringify({ ok: false, code: 'boom', message: 'patch broke' }));
        } else {
          res.end(JSON.stringify({ ok: true, data: {} }));
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    process.env.WP_BASE_URL = `http://127.0.0.1:${port}`;
    process.env.WP_USERNAME = 'marion';
    process.env.WP_APP_PASSWORD = 'secret-app-password';
    const { create_server } = await import('../../src/server.js');
    const mcp = create_server();
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'unit', version: '0.0.0' });
    await Promise.all([mcp.connect(b), client.connect(a)]);
    call = async (args) => {
      try {
        const res = (await client.callTool({ name: 'media_upload_many', arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
        return { isError: Boolean(res.isError), text: res.content.map((c) => c.text).join('\n') };
      } catch (e) {
        return { isError: true, text: (e as Error).message };
      }
    };
    close = async () => {
      await client.close();
      await mcp.close();
      await new Promise<void>((r) => server.close(() => r()));
    };
  });
  afterAll(async () => {
    await close();
    delete process.env.WP_MCP_UPLOAD_ROOT;
    await rm(root, { recursive: true, force: true });
  });
  beforeEach(() => {
    seen.length = 0;
    next_id = 100;
    fail_patch_for = null;
  });

  const file = (name: string, extra: Record<string, unknown> = {}) => ({ source: { type: 'file', path: name }, ...extra });

  it('uploads every item in order', async () => {
    const res = await call({ items: [file('a.png'), file('b.png'), file('c.png')] });
    expect(res.isError).toBe(false);
    expect(JSON.parse(res.text)).toEqual({
      uploaded: 3,
      failed: 0,
      results: [
        { index: 0, ok: true, id: 100, url: 'http://x/100.png' },
        { index: 1, ok: true, id: 101, url: 'http://x/101.png' },
        { index: 2, ok: true, id: 102, url: 'http://x/102.png' },
      ],
    });
  });

  it('keeps going after a bad item and reports the right indexes', async () => {
    const res = await call({ items: [file('a.png'), file('bad.svg'), file('c.png')] });
    expect(res.isError).toBe(false);
    const out = JSON.parse(res.text);
    expect(out.uploaded).toBe(2);
    expect(out.failed).toBe(1);
    expect(out.results[0]).toEqual({ index: 0, ok: true, id: 100, url: 'http://x/100.png' });
    expect(out.results[1].index).toBe(1);
    expect(out.results[1].ok).toBe(false);
    expect(out.results[1].error).toEqual(expect.any(String));
    expect(out.results[2]).toEqual({ index: 2, ok: true, id: 101, url: 'http://x/101.png' });
    expect(seen.filter((s) => s.method === 'POST')).toHaveLength(2);
  });

  it('counts a title failure after a good upload as failed and names the uploaded id', async () => {
    fail_patch_for = 100;
    const res = await call({ items: [file('a.png', { title: 'T' }), file('b.png')] });
    const out = JSON.parse(res.text);
    expect(out.uploaded).toBe(1);
    expect(out.failed).toBe(1);
    expect(out.results[0].ok).toBe(false);
    expect(out.results[0].error).toMatch(/attachment 100/);
    expect(out.results[1]).toMatchObject({ index: 1, ok: true, id: 101 });
  });

  it('refuses 0 items and 21 items', async () => {
    const zero = await call({ items: [] });
    expect(zero.isError).toBe(true);
    const many = await call({ items: Array.from({ length: 21 }, () => file('a.png')) });
    expect(many.isError).toBe(true);
    expect(seen).toHaveLength(0);
  });

  it('accepts exactly 20 items', async () => {
    const res = await call({ items: Array.from({ length: 20 }, () => file('a.png')) });
    expect(JSON.parse(res.text).uploaded).toBe(20);
  });
});
