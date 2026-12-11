import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { BridgeClient } from '../client.js';
import { tool_success, handle_tool_error } from '../types.js';
import { ALLOWED_UPLOAD_TYPES, mime_for_filename, read_file_capped, resolve_upload_file, upload_max_bytes } from '../upload-file.js';
import { MAX_URL_REDIRECTS, safe_url_fetch } from '../safe-url-fetch.js';

const SourceSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('url'),
    url: z.string().url().describe('Public http or https URL; private, local and reserved addresses are refused'),
  }),
  z.object({
    type: z.literal('base64'),
    data: z.string(),
    mime_type: z.string(),
    filename: z.string(),
  }),
  z.object({
    type: z.literal('file'),
    path: z.string().describe('Local file path, inside WP_MCP_UPLOAD_ROOT; a relative path is resolved against that root'),
    filename: z.string().optional().describe('Name to upload as; must have an allowed extension of the same type as the file'),
  }),
]);

/** Reads a local file for upload after every check: root, type, size, and the optional new name. */
async function read_file_source(source: { path: string; filename?: string }): Promise<{ buf: Buffer; mime: string; filename: string }> {
  if (process.env.MCP_TRANSPORT === 'http' && !process.env.WP_MCP_UPLOAD_ROOT?.trim()) {
    throw new Error(
      'The file source is refused on the HTTP transport until WP_MCP_UPLOAD_ROOT is set. The HTTP port has no authentication, ' +
        'and without an explicit root any client of the port could upload files from the server working directory. ' +
        'Set WP_MCP_UPLOAD_ROOT to the directory that holds the files, or use the url or base64 source.',
    );
  }
  const file = resolve_upload_file(source.path);
  let filename = file.filename;
  if (source.filename !== undefined) {
    if (/[\\/\x00-\x1f\x7f]/.test(source.filename) || source.filename.trim() === '' || source.filename.startsWith('.')) {
      throw new Error('filename must be a plain, visible file name: no folders, no control characters, no leading dot.');
    }
    const mime = mime_for_filename(source.filename);
    if (mime !== file.mime_type) {
      throw new Error(`filename "${source.filename}" is type ${mime}, but the file is ${file.mime_type}. Use a name with a matching extension.`);
    }
    filename = source.filename;
  }
  const buf = await read_file_capped(file.path, upload_max_bytes());
  return { buf, mime: file.mime_type, filename };
}

/** Checks a base64 source before it is sent: decoded size within the cap, allowed type, MIME matching the file name. */
function check_base64_source(source: { data: string; mime_type: string; filename: string }): void {
  const max = upload_max_bytes();
  const text = source.data;
  const padding = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
  const decoded = Math.max(0, Math.floor((text.length * 3) / 4) - padding);
  if (decoded > max) {
    throw new Error(`The base64 data is about ${decoded} bytes; the upload limit is ${max} bytes. Use a smaller file, or raise WP_MCP_UPLOAD_MAX_BYTES.`);
  }
  const mime = mime_for_filename(source.filename);
  if (source.mime_type.trim().toLowerCase() !== mime) {
    throw new Error(`mime_type "${source.mime_type}" does not match filename "${source.filename}", which is type ${mime}. Use a name and a mime_type of the same allowed type.`);
  }
}

async function resolve_source(
  source: z.infer<typeof SourceSchema>,
  client: BridgeClient,
  path: string,
  meta?: Record<string, string>,
): Promise<unknown> {
  if (source.type === 'url') {
    const { buf, mime, filename } = await safe_url_fetch(source.url);
    return client.upload_media(path, buf, mime, filename, meta);
  } else if (source.type === 'file') {
    const { buf, mime, filename } = await read_file_source(source);
    return client.upload_media(path, buf, mime, filename, meta);
  } else {
    check_base64_source(source);
    const body: Record<string, unknown> = {
      filename: source.filename,
      data: source.data,
      mime_type: source.mime_type,
      ...meta,
    };
    return client.upload_media_base64(path, body);
  }
}

const MAX_BATCH = 20;

const UploadItemSchema = z.object({
  source: SourceSchema,
  alt: z.string().optional(),
  caption: z.string().optional(),
  description: z.string().optional(),
  title: z.string().optional(),
  post_parent: z.number().int().optional(),
});

/** The single-item upload path shared by media_upload and media_upload_many: resolve, upload, optional title. */
async function upload_one(client: BridgeClient, input: z.infer<typeof UploadItemSchema>): Promise<unknown> {
  const meta: Record<string, string> = {};
  if (input.alt) meta.alt = input.alt;
  if (input.caption) meta.caption = input.caption;
  if (input.description) meta.description = input.description;
  if (input.post_parent !== undefined) meta.post_parent = String(input.post_parent);
  const data = await resolve_source(input.source, client, '/media/upload', meta);
  if (!input.title) return data;
  // The bridge returns the new attachment as { id, url, ... }.
  const id = (data as { id?: number } | null)?.id;
  if (typeof id !== 'number') throw new Error('The upload worked, but the bridge sent no attachment id, so the title was not set.');
  try {
    await client.patch(`/media/${id}`, { title: input.title });
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new Error(`The file was uploaded as attachment ${id}, but setting the title failed: ${why} Set it with media_update.`);
  }
  return { ...(data as object), title: input.title };
}

export function register(server: McpServer, client: BridgeClient): void {

  server.tool(
    'media_list',
    'List media attachments with optional filtering.',
    {
      mime_type: z.string().optional().describe('e.g. image/jpeg, application/pdf'),
      search: z.string().optional(),
      post_parent: z.number().int().optional().describe('Filter by parent post ID'),
      per_page: z.number().int().max(100).default(20),
      page: z.number().int().default(1),
    },
    { readOnlyHint: true },
    async (input) => {
      try {
        const params: Record<string, string> = {
          per_page: String(input.per_page),
          page: String(input.page),
        };
        if (input.mime_type) params.mime_type = input.mime_type;
        if (input.search) params.search = input.search;
        if (input.post_parent !== undefined) params.parent_post = String(input.post_parent);
        const data = await client.get('/media', params);
        return tool_success(data);
      } catch (err) {
        return handle_tool_error(err);
      }
    },
  );

  server.tool(
    'media_get',
    'Get full attachment details including all registered image sizes.',
    {
      id: z.number().int().positive(),
    },
    { readOnlyHint: true },
    async (input) => {
      try {
        const [detail, sizes] = await Promise.all([
          client.get(`/media/${input.id}`),
          client.get(`/media/${input.id}/sizes`),
        ]);
        return tool_success({ ...(detail as object), sizes });
      } catch (err) {
        return handle_tool_error(err);
      }
    },
  );

  server.tool(
    'media_upload',
    'Upload a new file from a URL, base64 data, or a local file. ' +
      `A local file ({type:"file", path}) must be inside WP_MCP_UPLOAD_ROOT (default: the server's working directory). ` +
      "A relative file path is resolved against WP_MCP_UPLOAD_ROOT, not the agent's working directory; absolute paths are safest. " +
      `It must not be hidden, and one of: ${Object.keys(ALLOWED_UPLOAD_TYPES).join(', ')} (SVG is refused). ` +
      'Base64 data ({type:"base64", data, mime_type, filename}) is checked the same way: allowed type, mime_type equal to the type of filename, decoded size within the cap. ' +
      'A URL ({type:"url", url}) must be http or https on a public address: loopback, private, link-local, CGNAT and other ' +
      `internal addresses are refused, also after a redirect; at most ${MAX_URL_REDIRECTS} redirects are followed; ` +
      'the response type (or, if it is missing or octet-stream, the URL extension) must be one of the allowed types. ' +
      'The size cap is WP_MCP_UPLOAD_MAX_BYTES (default 25 MiB, 26214400 bytes) for every source. ' +
      'Optional title sets the attachment title after the upload.',
    UploadItemSchema.shape,
    async (input) => {
      try {
        return tool_success(await upload_one(client, input));
      } catch (err) {
        return handle_tool_error(err);
      }
    },
  );

  server.tool(
    'media_upload_many',
    `Upload 1 to ${MAX_BATCH} files in one call, one after the other, in order. Each item takes the same fields as media_upload. ` +
      'A failed item does not stop the others. The result lists every item by index: { index, ok: true, id, url } or { index, ok: false, error }. ' +
      'The call itself succeeds even when items fail: check `failed` and the `ok` of each result. ' +
      'A relative file path is resolved against WP_MCP_UPLOAD_ROOT, not the agent\'s working directory; absolute paths are safest. ' +
      'If an error names an attachment id, the file was uploaded and only the title failed: do not upload it again, use media_update.',
    {
      items: z.array(UploadItemSchema).min(1).max(MAX_BATCH),
    },
    async (input) => {
      const results: Array<{ index: number; ok: true; id: unknown; url: unknown } | { index: number; ok: false; error: string }> = [];
      for (const [index, item] of input.items.entries()) {
        try {
          const data = (await upload_one(client, item)) as { id?: unknown; url?: unknown } | null;
          results.push({ index, ok: true, id: data?.id, url: data?.url });
        } catch (err) {
          results.push({ index, ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      }
      const uploaded = results.filter((r) => r.ok).length;
      return tool_success({ uploaded, failed: results.length - uploaded, results });
    },
  );

  server.tool(
    'media_update',
    'Update attachment metadata (alt, caption, description, title) without changing the file.',
    {
      id: z.number().int().positive(),
      alt: z.string().optional(),
      caption: z.string().optional(),
      description: z.string().optional(),
      title: z.string().optional(),
    },
    async (input) => {
      try {
        const { id, ...body } = input;
        const data = await client.patch(`/media/${id}`, body);
        return tool_success(data);
      } catch (err) {
        return handle_tool_error(err);
      }
    },
  );

  server.tool(
    'media_replace',
    'Replace the physical file for an existing attachment. The attachment ID and all post references are preserved. New thumbnail sizes are regenerated automatically. ' +
      `The source takes the same rules as media_upload (URL: http/https, public addresses only, at most ${MAX_URL_REDIRECTS} redirects; allowed types; size cap). ` +
      "A relative file path is resolved against WP_MCP_UPLOAD_ROOT, not the agent's working directory; absolute paths are safest.",
    {
      id: z.number().int().positive(),
      source: SourceSchema,
      alt: z.string().optional(),
      caption: z.string().optional(),
    },
    { destructiveHint: true },
    async (input) => {
      try {
        const meta: Record<string, string> = {};
        if (input.alt) meta.alt = input.alt;
        if (input.caption) meta.caption = input.caption;
        const data = await resolve_source(input.source, client, `/media/${input.id}/replace`, meta);
        return tool_success(data);
      } catch (err) {
        return handle_tool_error(err);
      }
    },
  );

  server.tool(
    'media_regenerate_sizes',
    'Trigger thumbnail regeneration without replacing the file.',
    {
      id: z.number().int().positive(),
    },
    async (input) => {
      try {
        const data = await client.post(`/media/${input.id}/regenerate`, {});
        return tool_success(data);
      } catch (err) {
        return handle_tool_error(err);
      }
    },
  );

  server.tool(
    'media_delete',
    'Permanently delete an attachment file and all generated sizes. Cannot be undone.',
    {
      id: z.number().int().positive(),
    },
    { destructiveHint: true },
    async (input) => {
      try {
        const data = await client.delete(`/media/${input.id}`, { force: 'true' });
        return tool_success(data);
      } catch (err) {
        return handle_tool_error(err);
      }
    },
  );
}
