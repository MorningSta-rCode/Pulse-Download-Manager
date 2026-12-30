# MCP access for Pulse downloads

## Intent

Pulse should expose a local Model Context Protocol (MCP) server so an AI assistant can inspect and manage the download queue without screen scraping or access to Pulse's internal state files. The user approved this architecture:

1. A Streamable HTTP MCP endpoint bound only to `127.0.0.1` in Pulse's main process.
2. A dependency-free stdio bridge that forwards JSON-RPC messages to that HTTP endpoint with the configured token.
3. A single tool layer shared by every client. The HTTP server is the only place where tools execute; the bridge contains no tool logic.

MCP is disabled by default. Enabling it, setting its port, reading its token, rotating the token and copying client configuration happen in a new `MCP` tab in Settings.

## Goals

- Serve the MCP Streamable HTTP endpoint at `http://127.0.0.1:<port>/mcp`.
- Require a 256-bit random bearer token on every HTTP request, compared in constant time.
- Reject non-local Host headers, unexpected Origin headers, CORS preflight requests, oversized bodies and unknown paths before any tool runs.
- Let assistants list, inspect, add, pause, resume, cancel, retry, remove, re-queue and reprioritize downloads, inspect queues and usage, and probe URLs before adding them.
- Support direct HTTP links, YouTube and other yt-dlp video links, HLS and DASH manifests, magnet links, and recognized LMS course pages.
- Require a separate opt-in permission before a tool may delete files. Removing a download record without deleting its file stays available without that permission.
- Never expose passwords, course accounts, bearer tokens, cookies, authorization headers or signed stream URLs through MCP tools, errors, logs or diagnostics.
- Provide the stdio bridge for clients that only support stdio, using Pulse's own executable with `ELECTRON_RUN_AS_NODE=1`, so no separate Node install is required.
- Keep the browser bridge origin checks unchanged.
- Localize all new Settings text in English, Persian, Japanese and Russian.

## Non-goals

- No remote or LAN access, no TLS termination, no OAuth and no multi-user accounts.
- No credentials, course accounts or login fields over MCP. LMS sign-in stays in Settings.
- No torrent file upload UI or FTP browser over MCP.
- No playlist expansion in this version. A playlist URL is rejected with a message asking for a single video URL.
- No arbitrary settings, diagnostics, file-system browser or application control over MCP.
- No changes to the browser bridge, existing download engines or existing IPC contracts beyond the additive MCP fields and methods.

## Constraints

- New repository docs, UI copy and tool descriptions must not use em dash or en dash characters or double percent signs.
- Preserve `README.md`, `README.fa.md`, `README.ja.md`, `README.ru.md`, open pull requests and existing release tags.
- Work test-first. Run fresh `npm test`, `npm run typecheck` and `npm run build` before claiming completion.
- Do not commit or push until the checks pass. Do not push unless asked.
- Keep the token out of settings export and import, diagnostics, logs, tasks, usage records and MCP tool output.
- Bound request bodies and paginate collection results so a tool call cannot return or accept unbounded data.

## Approaches considered

### A. Stdio MCP server only

Pulse would spawn a stdio server or bundle the SDK into a standalone script that reads state files directly.

Trade-off: simple client setup, but a second process would need its own state access, locking and tool implementation, and it could not easily call the live download manager.

### B. HTTP MCP server only

Pulse would expose the Streamable HTTP endpoint and users would configure only HTTP clients.

Trade-off: one process and one tool layer, but clients that only support stdio could not connect without a third-party proxy.

### C. Internal HTTP server plus dependency-free stdio bridge (chosen)

Tools execute once, in Pulse's main process, behind the HTTP endpoint. A small CommonJS bridge reads stdin, forwards JSON-RPC over HTTP with the token, and writes responses to stdout. It contains no Pulse imports and no tool logic.

Trade-off: two configuration samples, but every client shares one implementation and the HTTP server keeps the token check and redaction boundary in one place.

## Design

### 1. Architecture and process lifecycle

Add a main-process MCP area, `src/main/mcp/`:

- `tokens.ts` generates and validates bearer tokens.
- `redact.ts` converts manager records, probe results, usage records and error text into safe MCP output.
- `format.ts` renders Markdown and JSON tool responses and applies list pagination envelopes.
- `tools.ts` creates an MCP server with the Pulse tool definitions. It depends on a narrow `McpManager` interface and an app-info provider rather than importing Electron.
- `http.ts` owns the Node HTTP listener, Host/Origin/token checks, body limits and the Streamable HTTP handler.
- `service.ts` manages start, stop and reconfigure from settings, records running state and errors, builds client configuration samples and rotates tokens through its caller.
- `config.ts` builds HTTP and stdio client configuration samples from the endpoint, token, executable path and bridge path.

Use `createMcpHandler` from `@modelcontextprotocol/server` v2 with one `McpServer` factory per request. This gives a stateless server that serves both current and 2025-era clients. The Node listener adapts `IncomingMessage` to a web `Request`, passes responses back with streaming support, and closes the handler on stop. The SDK logger is silenced; `onerror` records only a generic, redacted message.

The HTTP handler is the single tool layer. The stdio bridge is a transport proxy only.

Lifecycle in `src/main/index.ts`:

- Create the service after `manager.init()`.
- Call `await mcpService.onSettings(store.settings)` during bootstrap. A failed bind does not block Pulse startup; it is stored as status error text.
- Start the listener only when `mcpEnabled` is true.
- On settings changes, stop or reconfigure when enabled state, port or token changes. Changes to the file-deletion permission take effect immediately because tools read it from current settings at call time.
- Stop the service during `before-quit` before `manager.shutdown()` so no tool call can reach a shutting-down manager.
- Bind failures such as a port in use set `running: false` and a readable error such as `Port 47831 is already in use.` in status. No stack trace is stored.

### 2. Settings and secret storage

Add four fields to `Settings`:

```ts
mcpEnabled: boolean          // default false
mcpPort: number              // default 47831, valid range 1024 to 65535
mcpToken: string             // 32 random bytes encoded as base64url
mcpAllowDeleteFiles: boolean // default false
```

Defaults and load normalization:

- `defaultSettings()` sets the defaults and generates a token when none exists.
- `Store.load()` accepts only booleans for the two permission flags, normalizes the port with the shared helper and falls back to `47831` when invalid, and replaces a missing or malformed token with a newly generated token.
- `manager.updateSettings()` rejects an invalid `mcpPort` with `MCP port must be a whole number between 1024 and 65535.` instead of silently accepting it.
- Generating a token at first load means the Settings tab can always show and copy a valid token, even while MCP is disabled. Rotation works while disabled too.

Token format and comparison:

- `generateMcpToken()` uses `randomBytes(32).toString('base64url')`.
- Accepted tokens match `[A-Za-z0-9_-]{32,128}`. Load normalization regenerates anything else.
- The HTTP layer compares `sha256(provided)` with `sha256(expected)` using `timingSafeEqual`, so different lengths still take constant time.
- The token is stored in `pulse-state.json` with the other settings. It is not encrypted at rest, matching the approved option. It is still treated as a secret at every output boundary.

Export, import and diagnostics:

- Add `mcpToken` to the exported-secret removal list.
- Refactor `ipc.ts` export and import to call `buildSettingsExportPayload` and `pickImportableSettings` from `settingsTransfer.ts`, removing the duplicate inline allowlist.
- Export may include `mcpEnabled`, `mcpPort` and `mcpAllowDeleteFiles`; the token is always removed.
- Import allowlist adds only `mcpPort`. Import never enables the server, never grants file-deletion permission and never accepts a token.
- After a successful settings import, notify both the browser bridge callback and the MCP service so an imported port takes effect.
- Diagnostics output and `pulse_get_status` never include the raw settings object. Tests assert the token and all other secret fields are absent.

### 3. HTTP transport and security

Listener:

- Bind `server.listen(port, '127.0.0.1')`. Never bind `0.0.0.0` or `::`.
- Serve only path `/mcp`. Other paths return 404 without creating an MCP server.
- Set `Cache-Control: no-store` and `X-Content-Type-Options: nosniff` on responses.
- Emit no CORS headers. Never answer OPTIONS with 204 or an allow list; return 405.

Validation order for `/mcp` requests:

1. Method must be POST, GET or DELETE; otherwise 405.
2. Host must equal `127.0.0.1:<actual listening port>`; otherwise 403.
3. If an Origin header is present, it must equal `http://127.0.0.1:<actual listening port>`. A missing Origin is allowed for native clients and the stdio bridge. Any other Origin, including `null`, returns 403.
4. Authorization must be exactly `Bearer <token>` with a case-insensitive scheme. Missing or wrong credentials return 401 with `WWW-Authenticate: Bearer` and body `Unauthorized`. The response never reflects the supplied header.
5. Enforce the body limit while reading the request stream, before the handler parses anything. The default is 1 MiB. A Content-Length over the limit or a stream that crosses it returns 413 and stops reading. The same limit is passed as `maxRequestBodySize` to `createMcpHandler`.
6. Dispatch to the MCP handler. Exceptions or rejected requests return a generic 500 body; details are redacted before any internal reporting.

After authentication, the raw Node request is converted to a web `Request` with an abort signal tied to client disconnect. The web response is streamed back with its status, headers and body. The server supports redirect-free, local-only access, so redirects are never required.

On stop, close the HTTP server, close active connections and close the MCP handler. In-flight tools may finish or abort according to their manager operations; the listener port is released before `stop()` resolves.

### 4. Tool layer and output redaction

All tools are registered once on the `McpServer` factory in `tools.ts`. The `pulse_` prefix is part of every tool name. Tool descriptions state that credentials are not accepted and that LMS sign-in belongs in Settings.

Common response behavior:

- Read-only tools accept `format: 'markdown' | 'json'`, default `markdown`.
- Mutation tools also accept `format`; JSON returns a stable object, Markdown returns a short confirmation plus the sanitized task summary.
- JSON output is pretty-printed JSON in a text content block. Markdown output uses headings and pipe tables with newlines and pipes escaped. Output uses hyphens, not em or en dashes.
- Tool errors return `isError: true` text through the SDK and never include stacks or raw manager error text. The handler catches errors, applies `redactText` and rethrows a clean message.
- Tools verify that a download ID exists and that queue IDs are real before calling manager mutators, because several manager methods silently ignore unknown IDs.

Pagination:

- `pulse_list_downloads` and `pulse_list_queues` accept `limit` (default 20, maximum 100) and `offset` (default 0).
- `pulse_get_usage` paginates its task breakdown with the same limits.
- Every paginated result returns `{ items, total, limit, offset, hasMore, nextOffset }`, where `nextOffset` is `null` at the end. Markdown includes a short page note when more items remain.
- Probe quality and format options are bounded per probed item and are returned in full.

Redaction boundary:

- Tools never serialize a `DownloadTask`, `ProbeResult`, `YoutubeProbe`, `LmsProbeResult` or `UsageSnapshot` directly. `redact.ts` projects allowlisted fields into plain objects.
- Task detail omits `headers` and `cookieJar` entirely. HTTP header values and cookies never appear.
- FTP output omits `username` and `password`; only host, port, secure flag, remote path, direction and remote size remain.
- LMS output omits `lms.streamUrl`. It may include the profile id, host, resource id, quality fields, manifest, capture flag and a URL-sanitized page URL.
- Torrent output omits `magnet`, `trackers` and torrent file paths. It may include info hash, peer counts, ratios, speed, selected file count and safe file names.
- YouTube and probe output omits thumbnails and arbitrary request headers. Direct probe output omits final signed URLs and response header maps.
- Podcast output omits the private feed URL. Usage output includes only aggregated byte counts and safe task metadata.
- `safeUrl()` keeps only scheme, host and path for HTTP, HTTPS and FTP URLs, dropping username, password, query string and fragment. It never returns a raw magnet URI; torrent sources are described by info hash. Credentials embedded in a URL are rejected when adding a download over MCP.
- `redactText()` scrubs URL query strings and fragments, `Bearer` and `Basic` credentials, and key/value patterns for authorization, cookie, token, password, secret, signature, key and API key fields. It is applied to error messages and any free-text field that originates outside the allowlist.
- Tests place unique sentinel secrets in headers, cookieJar, FTP password, LMS stream URL, signed direct URLs, thumbnails, podcast feed URLs, magnet trackers, usage names and errors, then assert none of the sentinels appear in JSON or Markdown output.

### 5. Tool catalog

The service registers these 14 tools:

1. `pulse_get_status`
   - Input: `format`.
   - Output: app name and version, platform, download counts by state, total downloaded bytes, current down and up speed, yt-dlp and ffmpeg availability, browser bridge running state, and MCP running state plus whether file deletion is permitted.
   - Never returns paths, settings, tokens or usage internals.

2. `pulse_list_downloads`
   - Input: optional `status`, `kind`, `queueId`, `query`, `limit`, `offset`, `format`.
   - Filters by exact state or kind when supplied. `query` matches id, name or file name, case-insensitively.
   - Preserves the manager's newest-first order. Returns summary items with id, kind, name, status, progress fraction, size, downloaded, speed, ETA, queue id, priority, timestamps and redacted error.

3. `pulse_get_download`
   - Input: `id`, `format`.
   - Returns the full allowlisted detail projection, including safe kind-specific metadata and paths. Fails clearly when the id is unknown.

4. `pulse_list_queues`
   - Input: `limit`, `offset`, `format`.
   - Returns the default queue id and paginated queues with schedule, limits, enabled state, task count and active task count.

5. `pulse_get_usage`
   - Input: optional `from` and `to` Unix milliseconds, `limit`, `offset`, `includeTasks` (default true), `format`.
   - Defaults to the last 24 hours. Rejects `from` greater than `to`.
   - Aggregates hours in the range into totals and maps by kind, category and host. Hosts are sorted by total bytes, capped at 20 with a truncation flag.
   - When enabled, returns a paginated task breakdown sorted by bytes descending. Task names are scrubbed with `redactText`.

6. `pulse_probe_url`
   - Input: `url`, `format`.
   - Rejects embedded URL credentials and unsupported schemes.
   - Magnet links return torrent kind and safe info hash or display name.
   - Recognized LMS pages call the LMS probe and return ready qualities, auth-required details pointing to Settings > Accounts, or capture-required details pointing to the browser extension. No credentials are collected.
   - HLS and DASH manifests and supported video platform URLs call the yt-dlp probe and return title metadata and selectable formats without thumbnails or request headers.
   - Other HTTP and HTTPS URLs call the direct HTTP probe and return file name, size, resumability and content type, without final signed URL or response headers.

7. `pulse_add_download`
   - Input: `url`, optional `formatId`, `fileName`, `queueId`, `start` (default true), `format`.
   - Classifies the URL and uses the same validation path as the UI:
     - Magnet: adds through `manager.addDownload`, which routes to torrents. `formatId` and `fileName` are rejected for magnets.
     - LMS page: probes first. Auth-required and capture-required results become tool errors with next steps. A ready result selects `formatId` when present, otherwise the default quality. An unknown explicit `formatId` fails with the valid ids listed. Adds with the probed title and LMS metadata, never with account fields.
     - Video platform or HLS/DASH manifest: probes first. Playlists are rejected. Selects `formatId` when present, otherwise the highest video format with height, or the first format. Adds one task with the selected selector, quality, audio flags and manifest metadata.
     - Direct HTTP or HTTPS: probes first so dead or malformed links fail immediately, then adds with the requested file name or the probed file name.
     - FTP, FTPS and all other schemes are rejected with a message to use Pulse directly.
   - Validates `queueId` against current queues; an unknown id fails instead of silently falling back to the default queue.
   - Returns the created task summary and the selected option id and label when applicable.

8. `pulse_pause_download`
   - Input: `id`, `format`.
   - Unknown id fails. Already paused returns `changed: false`. Pausable states are queued, connecting, downloading and verifying. Completed, failed, canceled and scheduled tasks fail with a clear reason. Calls `manager.pause(id)` and returns the resulting task summary.

9. `pulse_resume_download`
   - Input: `id`, `format`.
   - Allows paused, error, canceled and scheduled tasks. Rejects a task flagged `syncNeedsFreshLink` with a message that a fresh link is required. Already active or queued tasks fail with `changed: false` semantics in the message. Calls `manager.resume(id)`.

10. `pulse_cancel_download`
    - Input: `id`, `format`.
    - Stops the active transfer and keeps the record parked, matching Pulse's cancel action. Allowed for queued, scheduled, connecting, downloading and verifying tasks. Already parked or finished tasks fail with their status. Calls `manager.cancel(id)`.

11. `pulse_retry_download`
    - Input: `id`, `format`.
    - Allowed only for error or canceled tasks and rejects `syncNeedsFreshLink`. Calls `manager.retry(id)` and returns the queued task.

12. `pulse_remove_download`
    - Input: `id`, optional `deleteFiles` (default false), `format`.
    - Always allowed with `deleteFiles` false or omitted. Removes the record and the manager's own cleanup rules, without deleting downloaded data.
    - With `deleteFiles` true, requires current `mcpAllowDeleteFiles` to be true. Otherwise fails with a message telling the user to enable file deletion in Settings > MCP. With permission, calls `manager.remove(id, true)`.
    - Unknown id fails. Returns whether files were requested for deletion.

13. `pulse_set_download_queue`
    - Input: `id`, `queueId`, `format`.
    - Verifies both the task and the queue. Returns `changed: false` when already assigned. Calls `manager.setTasksQueue([id], queueId)` and returns the updated task.

14. `pulse_set_download_priority`
    - Input: `id`, integer `priority` from -2 to 2 inclusive, `format`.
    - Verifies the task, calls `manager.setTaskPriority(id, priority)` and returns the updated task. Priorities are ordered by the existing manager schedule.

### 6. Stdio bridge, packaging and client samples

Add `resources/mcp/pulse-mcp.cjs`:

- Plain CommonJS using only Node core modules. No build step and no bundled dependencies.
- Reads line-delimited JSON-RPC from stdin. Blank lines are ignored. Invalid JSON receives a parse-error response on stdout only when a response can be formed.
- Sends each message with an HTTP POST to `PULSE_MCP_URL` with `Authorization: Bearer <PULSE_MCP_TOKEN>`, `Content-Type: application/json` and `Accept: application/json, text/event-stream`.
- Streams concurrent requests without serializing the whole session. Responses are written to stdout one JSON message per line.
- Handles JSON responses and `text/event-stream` responses. For SSE, collects `data:` lines until a blank line, joins them and emits each parsed JSON message. A 202 with no body emits nothing.
- Tracks `mcp-session-id` response headers and the negotiated `MCP-Protocol-Version` if a server sends them, and includes them on later requests. Pulse's own server is stateless, but this keeps the bridge compatible with sessionful HTTP endpoints.
- On non-2xx or network failure, forwards a JSON-RPC error response for a request id. Messages are generic: unauthorized token, Pulse not running or MCP disabled, or unreachable endpoint. It never echoes the token, request headers or an arbitrary server body.
- Requires `PULSE_MCP_URL` and `PULSE_MCP_TOKEN`. Missing configuration writes a short error to stderr and exits with code 1 before reading stdin.
- Writes only protocol traffic to stdout. Diagnostics go to stderr. Exits after stdin closes and pending requests settle; aborts pending requests on SIGINT or SIGTERM.

Configuration:

- `PULSE_MCP_URL` defaults to empty and is required; the generated sample always sets `http://127.0.0.1:<port>/mcp`.
- The stdio sample uses `command: <Pulse executable>`, `args: [<path to pulse-mcp.cjs>]`, and env `ELECTRON_RUN_AS_NODE=1`, `PULSE_MCP_URL` and `PULSE_MCP_TOKEN`.
- The HTTP sample uses the endpoint and an `Authorization: Bearer <token>` header. Both samples are formatted JSON objects under `mcpServers.pulse` and say in the Settings UI that the copied text contains the token.
- Resolve the bridge path to `join(process.resourcesPath, 'mcp', 'pulse-mcp.cjs')` when packaged and `join(app.getAppPath(), 'resources', 'mcp', 'pulse-mcp.cjs')` in development.
- Add `resources/mcp` to electron-builder `extraResources` under target `mcp`.

### 7. Settings UI and localization

Extend `SettingsTab` with `mcp`, add a `Plug` icon entry after Tools and before Accounts, and add a fallback settings block with the four new fields.

The MCP tab contains:

- Title and short explanation that the server is local, disabled by default and requires the token.
- Enable toggle with hint and a note that changes apply when Save is pressed.
- Port number field with range hint and client-side validation matching the shared helper.
- Running status row loaded from `mcpStatus()` when the tab opens. Shows Running, Stopped, or the bind error. Shows the endpoint `http://127.0.0.1:<port>/mcp`.
- Token row in a read-only monospace field, masked by default, with show or hide, copy and rotate controls. Rotation calls the dedicated IPC handler, replaces the token immediately and shows a success toast. Copy uses the clipboard IPC.
- Copy HTTP config and Copy stdio config buttons. They call `mcpConfigs()` so the sample uses the real executable, bridge path, endpoint and current token. Each shows a copied toast. A note warns that the copied JSON contains the token.
- A separate warning card for file deletion with its own off-by-default toggle, explaining that removal without file deletion remains available and that enabling this permits MCP tools to delete download files.

Renderer and IPC additions:

- `McpStatus` and `McpClientConfigs` in `src/shared/types.ts` or a shared MCP module. Status carries enabled, running, port, endpoint and optional error. Configs carries the HTTP and stdio JSON strings. Neither type contains a token field in status.
- IPC channels `mcpStatus`, `mcpConfigs` and `mcpRotateToken`. Types on `PulseAPI` and preload wrappers.
- `registerIpc` receives an MCP callback object with `status()`, `configs()` and `onSettings(settings)`. The existing updateSettings handler awaits `mcp.onSettings(settings)` after saving. The importSettings handler does the same.
- Rotate token handler generates a token, saves it through manager.updateSettings, notifies MCP so the listener restarts with the new token and returns the updated settings. Old tokens stop working immediately.

Localization:

- Add matching `settings.tabs.mcp` and `settings.mcp` blocks to English, Persian, Japanese and Russian dictionaries.
- Keep Persian and Japanese text concise enough for buttons and cards in the 1060px modal.
- Do not use em dash, en dash or double percent signs in any locale.

### 8. Testing and verification

Add test files and register them in `scripts/run-tests.mjs` and `tsconfig.test.json`:

- Redaction tests: sentinel secrets in every sensitive field and in error text; JSON and Markdown outputs; page envelope behavior.
- Tool tests with a fake manager: all 14 tool names, unknown id and queue errors, filtered and paginated downloads, queue counts, usage aggregation and task pagination, status shape, URL classification for direct, YouTube, manifest, magnet and LMS, auth-required and capture-required add failures, quality and format selection, delete permission gate, format JSON and Markdown, no raw secrets.
- HTTP tests: bind address is `127.0.0.1`; endpoint is `/mcp`; missing and wrong bearer tokens return 401 without CORS; bad Host and Origin return 403; missing Origin is accepted; OPTIONS returns 405; wrong path returns 404; oversized declared and streamed bodies return 413; a real MCP client lists tools and calls a tool through `StreamableHTTPClientTransport` with the bearer header; token rotation invalidates the old token; port-in-use sets an error status without crashing; stop releases the port.
- Bridge tests: spawn `resources/mcp/pulse-mcp.cjs` with Node, send initialize and tool calls through the real test server, parse line-delimited stdout, test SSE parsing, test missing env exit, and test unauthorized error output does not contain the token.
- Settings and export tests: token removal on export, restricted keys rejected on import, port only allowed from MCP keys, default and invalid load values, port validation error. Config sample tests assert paths, env and `ELECTRON_RUN_AS_NODE=1`.
- Static checks: `node --check resources/mcp/pulse-mcp.cjs`, forbidden character scan of new docs and changed UI copy, and `git diff --check`.

Manual verification after automated checks:

- Build and launch Pulse. Enable MCP in Settings and confirm running status and endpoint.
- Connect with the copied HTTP sample and with the copied stdio sample. List tools, list downloads, probe a direct URL and pause or resume a download.
- Confirm the token is absent from exported settings, diagnostics, MCP tool output and console logs.
- Confirm deleting files fails while the file deletion toggle is off and succeeds after enabling it.
- Live LMS verification still requires a real course account and a second supported LMS sample. Record that as an open verification item rather than claiming it was exercised.

## Security checklist

- [ ] Listener binds only to `127.0.0.1`; Host and Origin checks are strict.
- [ ] No CORS headers; OPTIONS is rejected.
- [ ] 256-bit token, constant-time comparison, token rotation invalidates the old value.
- [ ] Request body size is bounded before buffering and inside the MCP handler.
- [ ] No credentials, tokens, cookies, authorization headers or signed URLs in tool output, errors or logs.
- [ ] LMS sign-in never happens over MCP.
- [ ] File deletion requires the separate opt-in permission; record removal remains available without it.
- [ ] Token excluded from export, import, diagnostics, tasks, usage and MCP tools.
- [ ] Browser bridge origin verification remains unchanged.
