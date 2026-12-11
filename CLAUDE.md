# wp-agent-mcp

**Version:** 1.0.0 | **Transport:** stdio (default) or HTTP port 3456 | **Stack:** TypeScript, Node 20+, MCP SDK

## What

MCP server that gives AI agents full control over a WordPress site — posts, media, plugins, themes, menus, taxonomy, options, users, and WP-CLI — via a companion PHP bridge plugin installed on the target WordPress site.

## Quick Start

```bash
./setup.sh              # Install deps, build, create .env
# Edit .env with your WordPress credentials
npm run dev             # Start dev server (tsx watch, no build step)
npm run inspect         # Open MCP Inspector UI against the built server
```

## Commands

```bash
# Development
npm install             # Install dependencies
npm run dev             # Start server with hot reload (tsx watch src/index.ts)
npm run build           # Compile TypeScript → dist/
npm run inspect         # Launch MCP Inspector against dist/index.js

# Testing
npm test                # Run tests with vitest
# Contract tests (tests/contract) drive the real MCP tools against a live bridge and
# skip themselves unless BRIDGE_TEST_URL / BRIDGE_TEST_USER / BRIDGE_TEST_PASSWORD are set.
# Test files run one at a time (fileParallelism: false) because they share one WordPress.
# Stand up a throwaway WordPress and run everything with one command:
#   ../php-agent-bridge/dev/run-contract-tests.sh .   (see that repo's CLAUDE.md; needs podman or docker)
# CI (.github/workflows/ci.yml) runs typecheck + build + unit tests on Node 20/22, then this against the
# php-agent-bridge branch with the same name as the PR's, but only while that branch has an open PR (else main).

# Run the compiled server directly
node dist/index.js      # stdio transport (default)
MCP_TRANSPORT=http MCP_HTTP_PORT=3456 node dist/index.js   # HTTP transport
```

## Architecture

```
src/
  index.ts        Entry point — picks stdio or HTTP transport from MCP_TRANSPORT
  config.ts       Reads env vars; fails fast on missing required vars
  server.ts       Creates McpServer and registers all tool modules
  client.ts       BridgeClient — authenticated HTTP fetch with retry logic
  types.ts        BridgeEnvelope, BridgeError, tool_success/tool_error helpers
  env.ts          validate_env (all problems at once; trims quotes), config_help
  errors.ts       explain_http_failure / explain_network_error / enrich_error: plain-language failures
  diagnostics.ts  run_diagnostics (config → reach → authenticate → bridge) + format_report; used by
                  the bridge_status tool and `node dist/index.js --check` (check.ts)
  confine.ts      confine_path: keeps local paths inside a configured root (build_dir, upload files)
  upload-file.ts  upload allowlist, size cap, resolve_upload_file
  safe-url-fetch.ts  safe_url_fetch for the `url` upload source: http/https only, public addresses only
                  (checked in the connect-time lookup of node:http/https, so DNS rebinding cannot pass),
                  at most 3 redirects each checked again, size cap, allowlisted types. Not safe-fetch.ts,
                  which keeps WordPress credentials on their origin.
  tools/
    posts.ts      post_list, post_get, post_upsert, post_delete, post_duplicate
    media.ts      media_list, media_get, media_upload, media_upload_many, media_update, media_replace,
                  media_regenerate_sizes, media_delete
    taxonomy.ts   term_list, term_create, term_update, term_delete
    options.ts    option_get, option_set, option_schema
    menus.ts      menu_list, menu_get, menu_item_add, menu_item_update, menu_item_delete
    plugins.ts    plugin_list, plugin_get, plugin_install, plugin_activate,
                  plugin_deactivate, plugin_update, plugin_delete,
                  plugin_options_get, plugin_options_set
    themes.ts     theme_list, theme_get, theme_install, theme_activate,
                  theme_update, theme_delete, theme_mods_get, theme_mods_set,
                  customizer_export, customizer_import
    users.ts      user_list, user_get
    files.ts      file_list, file_read, file_write, file_delete, file_backups,
                  file_restore
    apps.ts       app_deploy, app_list, app_get, app_rollback, app_delete
                  (app_deploy zips a local build_dir with fflate, or takes a prebuilt zip;
                  build_dir is confined to WP_MCP_BUILD_ROOT — see Configuration)
    status.ts     bridge_status
    headless.ts   headless_get, headless_set, headless_preview_link
    content.ts    content_model_get, content_type_set/delete, content_taxonomy_set/delete,
                  content_meta_set/delete
    templates.ts  template_list, template_get, template_resolve, template_set, template_reset,
                  template_backups, template_restore, template_validate, theme_validate, theme_scaffold
    global-styles.ts  global_styles_get, global_styles_set, global_styles_reset,
                  global_styles_backups, global_styles_restore
    cli.ts        wp_cli_run
    database.ts   db_list_tables, db_get_schema, db_select, db_query
```

`BridgeClient` calls `{WP_BASE_URL}/wp-json/agent/v1/*` with HTTP Basic auth (WordPress Application Password). All responses use `{ ok, data }` / `{ ok, code, message }` envelopes. The client retries on 5xx up to 3 times with exponential backoff. POST/PATCH/DELETE requests include an `X-Idempotency-Key` UUID header for safe retries.

## Key Files

```
src/index.ts          Transport selection and startup
src/server.ts         Tool registration hub — add new tool files here
src/client.ts         All HTTP communication with the WordPress bridge
src/config.ts         Environment variable parsing and validation
src/types.ts          Shared types and tool result helpers
endpoints.md          Full PHP bridge REST API reference
.env.example          Required environment variables template
```

## Configuration

All configuration is via environment variables. Copy `.env.example` to `.env`:

| Variable | Required | Description |
|----------|----------|-------------|
| `WP_BASE_URL` | Yes | WordPress site URL, e.g. `https://yoursite.com` |
| `WP_USERNAME` | Yes | WordPress username for the agent account |
| `WP_APP_PASSWORD` | Yes | WordPress Application Password (Users > Profile > Application Passwords) |
| `MCP_TRANSPORT` | No | `stdio` (default) or `http` |
| `MCP_HTTP_PORT` | No | HTTP port when `MCP_TRANSPORT=http` (default: `3456`) |
| `LOG_LEVEL` | No | `debug`, `info` (default), `warn`, or `error` |
| `WP_MCP_BUILD_ROOT` | No | Directory `app_deploy`'s `build_dir` must live inside (default: the server's working directory). Refused as a root: `/`, your home directory, and any directory that contains it (e.g. `/Users`). `build_dir` may not be, or sit inside, a hidden directory (`.aws`, `.git`, …). Keeps an agent from publishing arbitrary local files to the site. |
| `WP_MCP_UPLOAD_ROOT` | No | Directory the `file` source of `media_upload`, `media_upload_many` and `media_replace` must live inside (default: the server's working directory; a relative path is resolved against it). Required when `MCP_TRANSPORT=http` (the file source is refused otherwise: the port has no authentication). Same refusals as `WP_MCP_BUILD_ROOT`: `/`, your home directory and any directory that contains it; hidden files and directories are never uploaded. Only png, jpg/jpeg, gif, webp, avif and pdf are allowed (SVG is refused on purpose). |
| `WP_MCP_UPLOAD_MAX_BYTES` | No | Largest file the upload tools will send, in bytes (default: `26214400`, 25 MiB). Applies to file, URL and base64 sources. |

A `url` upload source (media_upload, media_upload_many, media_replace) is fetched by the server, so it is guarded:
`http`/`https` only, and the host may not resolve to a loopback, private, link-local, unique-local, unspecified,
CGNAT, multicast or reserved address (IPv4-mapped forms included). The check runs on the address actually
connected to. At most 3 redirects, each checked again. The response type must be on the upload allowlist. The whole fetch has one 60 s deadline.
All three sources (file, url, base64) are checked against the allowlist and the size cap; for base64 the
`mime_type` must also equal the type of `filename`.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).
