# Plan: local file uploads and batch uploads for media

**Repo:** `wp-agent-mcp` · **Branch:** `feat/media-file-upload` · **Worktree (m2):** `~/worktrees/onyx/wp-mcp-file-upload`
**Spec:** none separate. This plan is the spec. Source: owner request, 2026-12-11.

## Problem

`media_upload` accepts only a public URL or base64 data. An agent that has a local image (for example a banner it rendered) cannot upload it without either pasting hundreds of KB of base64 into a tool call or reading the WordPress password itself. The MCP server already runs locally and holds the credentials, so it must read the file.

The URL source also calls plain `fetch(source.url)` with no limits. An agent (or an injected prompt) can make the server fetch an internal address and publish the response to a public website.

## Global constraints

- **Host rule.** You run on m2. Do not run `npm`, `npx`, `tsc` or `vitest` on m2. Run every install, build and test on m4 with this one command (from m2):
  ```sh
  rsync -a --delete --exclude node_modules --exclude dist --exclude .superpowers \
    ~/worktrees/onyx/wp-mcp-file-upload/ nmi-m4.local:worktrees/onyx/wp-mcp-file-upload/ && \
  ssh nmi-m4.local 'zsh -lc "cd ~/worktrees/onyx/wp-mcp-file-upload && npm ci --silent && npx tsc --noEmit && npx vitest run"'
  ```
  Git commands (status, add, commit) run on m2 in the worktree. Do not push.
- Follow the repo `CLAUDE.md` (snake_case functions, `tool_success` / `handle_tool_error`, zod schemas, plain-language errors that say how to fix the problem).
- Reuse the confinement rules of `resolve_build_dir` (`src/tools/apps.ts`): lexical check before any filesystem probe, symlinks resolved and checked again, roots that are `/`, the home directory or contain it are refused, any hidden path segment below the root is refused. Do not weaken `resolve_build_dir`; its existing tests must still pass unchanged.
- Never log or return credentials. Error text must not reveal whether a path outside the root exists.
- Contract tests skip themselves without `BRIDGE_TEST_*`; unit tests must cover all new logic with no network and no live WordPress (use `tests/helpers/fake-wp.ts` or a local `http` server).
- Exact values:
  - Upload root env var: `WP_MCP_UPLOAD_ROOT` (default: the current working directory, same as `WP_MCP_BUILD_ROOT`).
  - Size cap env var: `WP_MCP_UPLOAD_MAX_BYTES`, default `26214400` (25 MiB). Applies to file and URL sources.
  - Allowed extensions → MIME: `png`→`image/png`, `jpg`/`jpeg`→`image/jpeg`, `gif`→`image/gif`, `webp`→`image/webp`, `avif`→`image/avif`, `pdf`→`application/pdf`. Case-insensitive. Everything else is refused (SVG is refused on purpose: script risk).
  - Batch limit: 1 to 20 items per `media_upload_many` call.
  - URL source: schemes `http` and `https` only; at most 3 redirects, each hop checked again.

## Task 1: `file` source for `media_upload`

1. Move the generic confinement logic out of `resolve_build_dir` into a new module `src/confine.ts` with one exported function, for example `confine_path(path, root_setting, { env_name, kind: 'file' | 'dir' })`. `resolve_build_dir` calls it with `kind: 'dir'` and `WP_MCP_BUILD_ROOT`, and its messages stay the same.
2. Add `resolve_upload_file(path, root_setting = process.env.WP_MCP_UPLOAD_ROOT)` that calls `confine_path` with `kind: 'file'` and `WP_MCP_UPLOAD_ROOT`. It refuses a directory, a non-regular file, a hidden file name, a file over the size cap (checked with `stat` before reading) and an extension not in the allowlist. It returns `{ path, mime_type, filename, size }`.
3. Extend `SourceSchema` in `src/tools/media.ts` with `{ type: 'file', path: string, filename?: string }`. `filename` overrides the uploaded name; its extension must also be in the allowlist and must map to the same MIME type as the file. Read the file and send it through the existing `client.upload_media` (multipart).
4. Add an optional `title` to `media_upload`. If set, after the upload call `client.patch('/media/<id>', { title })`. Read `tests/helpers/fake-wp.ts` and the bridge response shape to find the attachment id field; state what you found in your report.
5. Update the `media_upload` description so an agent knows: local files are allowed only inside `WP_MCP_UPLOAD_ROOT`, the allowed types, and the size cap.
6. Tests (`tests/unit/upload-file.test.ts`): accepted PNG in root; refused: path outside root, `..` escape, symlink in root pointing out, hidden segment, directory, wrong extension, SVG, over the cap, root too broad, filename override with a different MIME. One test that drives the `media_upload` tool with a file source against a fake WordPress and checks the multipart body has the right bytes, MIME and filename, and that `title` triggers the patch.
7. Docs: add `WP_MCP_UPLOAD_ROOT` and `WP_MCP_UPLOAD_MAX_BYTES` to the Configuration section of `CLAUDE.md` and `README.md`, and to `.env.example` if that file exists.

## Task 2: `media_upload_many`

1. New tool `media_upload_many` in `src/tools/media.ts`. Input: `items`, an array of 1 to 20 objects `{ source, title?, alt?, caption?, description?, post_parent? }`, where `source` is the same schema as `media_upload` (`file`, `url` or `base64`).
2. Upload items one at a time, in order. Share the single-item code path with `media_upload` (no copied logic). A failed item does not stop the others.
3. Return `{ uploaded: n, failed: m, results: [{ index, ok: true, id, url } | { index, ok: false, error }] }`. `url` is the attachment source URL from the upload response.
4. Tests (`tests/unit/upload-many.test.ts`): all succeed; one bad item in the middle fails and the rest succeed, with the right indexes; 0 items and 21 items are refused by the schema.
5. Add the tool to the tool lists in `CLAUDE.md` and `README.md`.

## Task 3: safer URL source

1. In the URL branch of `resolve_source`, refuse schemes other than `http`/`https`.
2. Resolve the host with `dns.lookup(host, { all: true })` and refuse if any address is loopback, private (RFC 1918), link-local (`169.254.0.0/16`, `fe80::/10`), unique-local (`fc00::/7`), unspecified, CGNAT (`100.64.0.0/10`), or an IPv4-mapped IPv6 form of these. Refuse IP-literal hosts in those ranges too.
3. Fetch with `redirect: 'manual'`; follow at most 3 redirects, and check each new URL with steps 1 and 2.
4. Enforce `WP_MCP_UPLOAD_MAX_BYTES`: refuse when `Content-Length` is larger, and stop reading the body when the received bytes pass the cap.
5. Refuse a response whose MIME type (or, when the type is missing or `application/octet-stream`, the URL extension) is not in the allowlist.
6. Tests (`tests/unit/upload-url.test.ts`): each refused range (with an injectable resolver so no real DNS is used), a redirect to a private address, too many redirects, `file:` and `ftp:` schemes, oversize by header and by body, and one accepted case against a local test server (allow it in the test through the injectable resolver or an explicit test-only allow option that the tool never sets).
