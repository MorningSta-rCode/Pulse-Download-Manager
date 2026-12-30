# Protected course video downloads: generic LMS profiles plus browser capture

## Intent

Pulse should download recorded session videos from learning platforms whose pages hide the real media URL behind a login and a site API. Classino (`https://panel.classino.com/my-courses/sessions/<uuid>/video`) is the first concrete case, but the request covers similar course platforms whose links mostly share the same page shape.

The user has approved a hybrid approach:

1. A site profile system for automatic link resolution after pasting a page URL (Classino first).
2. A browser extension capture fallback that works on other sites without a profile by taking the real stream URL, cookies, referrer and user agent from the browser.
3. A native downloader for the captured or resolved MP4/HLS stream, with quality selection, pause, cancel and resume.

There is no separate Classino or LMS tab. Recognized links stay in the existing Direct link tab of Add download. Credentials are entered and managed only in Settings.

## Goals

- Recognize course session video pages on Classino and similar LMS hosts from a pasted URL.
- Resolve Classino session metadata and stream URLs through the Classino API with mobile and password login.
- Keep credentials encrypted at rest with Electron `safeStorage`, separate from normal settings, and never exported, imported or placed in task state.
- Provide a small profile interface so additional sites can be added without rewriting the engine; a generic URL shape can trigger the browser capture flow even when no API profile exists.
- Download resolved or captured direct MP4 files with HTTP Range resume.
- Download resolved or captured HLS with quality selection, segment retries, pause/cancel/resume and ffmpeg remux to MP4 when available, otherwise keep a valid TS file.
- Extend the existing browser extension and bridge so a user can play a protected page in the browser and send the captured stream to Pulse, where it becomes a native LMS download instead of going through yt-dlp.
- Integrate the new task kind into the task list, details, usage page, filters, usage recording, cleanup, queues and all four UI languages.

## Non-goals

- No DRM bypass, no widevine, no SAMPLE-AES or encrypted HLS decryption.
- No separate Classino/LMS tab in Add download.
- No HTML page downloads for recognized LMS pages, including in batch mode.
- No generic web scraping engine that guesses every site's HTML or API.
- No import or export of accounts, passwords or tokens.
- No compatibility with `~/.classino_dl_token`; that file is not read or written.
- No changes to the existing YouTube, direct HTTP, torrent, FTP, podcast or Pulse Share protocols except where the new task kind must be listed or handled.

## Constraints

- Keep existing `README.md`, `README.fa.md`, `README.ja.md`, `README.ru.md`, open PRs #8, #43, #46, and tags `v1.0.79`, `v1.0.81` untouched.
- Keep the browser bridge origin checks unchanged.
- New repository docs and chatbot text must not use em dash or en dash characters or double percent signs.
- All network calls for API requests, playlists and media segments use the app's client network path (`proxiedFetch` or an equivalent existing helper) so the configured proxy still applies, including proxy authentication.
- Use `safeStorage` when available. If it is unavailable, refuse to save credentials; never fall back to plaintext.
- Work test-first and verify with fresh `npm test`, `npm run typecheck` and `npm run build` before claiming completion.

## Approaches considered

### A. Automatic site profiles only

Each supported site gets a small API adapter. Pasting a link can resolve and download automatically.

Trade-off: clean experience for supported sites, but every new site requires a profile and API inspection, and unsupported sites fail with no path except raw stream URLs.

### B. Browser capture only

Any LMS page is opened in the browser through the extension; the extension records the media request and sends stream URL, cookies and headers to Pulse.

Trade-off: broad coverage without per-site API work, but requires the extension and one play action, and cannot resolve a link automatically from the paste box.

### C. Hybrid (chosen)

Recognize LMS page shapes in Direct link. Use built-in profiles such as Classino for automatic paste-link resolution. When no profile matches, credentials are missing, or resolution fails, guide the user to the existing browser extension capture flow and download the captured stream with the native engine.

Trade-off: more moving parts than either single path, but it gives the requested paste-link flow for Classino-like sites and still covers other similar sites.

## Design

### 1. URL recognition and the new task kind

Add shared helpers in `src/shared/urls.ts`:

- `LmsPageInfo` contains `host`, optional extracted `resourceId`, and optional `profileHint`.
- `lmsPageInfo(raw)` returns matched LMS page information or `null`.
- `isLmsPageUrl(raw)` is the boolean wrapper used by UI, batch filtering, extension bridge validation and main-process routing.

Recognition has two layers:

1. **Built-in profile match.** The Classino profile matches `panel.classino.com` session URLs, including `/my-courses/sessions/<id>/video`, and extracts the UUID with the same `[0-9a-f]{8}-[0-9a-f-]{27,}` convention used by the reference Python script. Profile matchers own host-specific path rules.
2. **Generic course page shape.** On any host, a path ending in a session or lesson video page is recognized when it contains a `sessions`, `session`, `lessons` or `lesson` segment followed by an id segment matching `[A-Za-z0-9_-]{4,}`, optionally followed by `/video`, `/watch` or `/play`. Query strings are ignored for matching, and URLs whose last path segment has a file extension are excluded. This list is centralized in one regex/helper so more shapes can be added with tests.

`isDirectBatchUrl` returns false for any LMS page URL, so batch paste does not create HTML downloads. `scanClipboardUrls` may still report them as URL-shaped entries, but they are not in the direct batch subset.

Add `'lms'` to `TaskKind`. User-facing labels call it a course or protected video in all four languages. Existing task kinds keep their behavior.

### 2. Profile framework and the Classino profile

Create a main-process module area such as `src/main/lms/` with a profile registry and pure helpers. A profile declares:

- Stable id and display name.
- URL matcher returning `{ origin, resourceId, pageUrl }` when the URL belongs to the profile.
- Authentication field descriptor list for the Settings UI: field key, input type (`text` or `password`), autocomplete hint and localized label key.
- Whether the profile uses a fixed origin or accepts an origin supplied from a matched URL.
- `probe`: authenticate if needed and return session title plus available quality options.
- `resolveStream`: authenticate if needed and return the actual media URL plus request headers needed for playlists and segments.

Profiles are registered in main only. The renderer receives generic descriptors and results over IPC; it does not import profile code.

The first profile is `classino` and follows the reference script:

- API base is `https://panel.classino.com/api/v1`. Requests use JSON `Content-Type` and `Accept`, `accept-language: fa-IR`, `X-Client-Platform: web`, a desktop browser User-Agent, `Referer: https://panel.classino.com/` and `Origin: https://panel.classino.com`.
- Login is `POST /auth/login/password` with `{"mobile": "...", "password": "..."}` and returns `{"token": "..."}`. The token is sent as `Authorization: Bearer <token>`.
- Tokens are cached in memory only. A 401 clears the cached token, logs in again with the stored account and retries the request once. A second 401 becomes an authentication error.
- Session detail is `GET /course/class-session/<id>`. Video qualities come from resources where `type == "CLASS_SESSION_VIDEO"` and `quality` is present. The UI/API mapping is `360` to `MD`, `720` to `HD`, `1080` to `FHD`; if the requested quality is missing, use the first available quality as the script does.
- Title extraction walks the detail response recursively, checking keys in priority order `title`, `name`, `session_title`, `class_session_title` at each object before descending.
- Stream resolution is `POST /resource/course/class-session/<id>/watch/video/offline/<quality>` with JSON `{"class_session_id": "<id>", "quality": "<quality>"}`. The stream URL is the first recursively found string starting with `http` that contains `.m3u8`, `.mp4`, `.smil` or `type=m3u8`.
- Profile request headers and token are added to stream, playlist and segment requests in memory. They are not persisted into task records. Task records store only the page URL, resource id, profile id and selected quality.

Future sites get a new profile module and tests. If a site only matches the generic URL shape but has no profile, the UI takes the capture fallback path.

### 3. Secure accounts and Settings UI

Add an encrypted account store in main, persisted separately from `pulse-state.json`, for example `<userData>/lms-accounts.json`.

- Each record stores non-secret indexing data (`id`, `profileId`, `origin`, `updatedAt`) plus an encrypted blob produced with `safeStorage.encryptString` containing all account fields such as mobile/username and password.
- The store never writes passwords or tokens in plaintext.
- If `safeStorage.isEncryptionAvailable()` is false, saving fails with a clear error. There is no plaintext fallback.
- Login tokens live only in the main-process memory cache and are cleared on account update, account removal, authentication failure and app exit. Nothing is written to `~/.classino_dl_token`.
- Listing accounts returns safe metadata and a display identifier, never the stored password. Editing an account requires re-entering the password.
- There is one saved account per profile and origin; saving again replaces that account's encrypted fields.
- The account store is not part of `Settings`, not part of the settings export, not accepted by the settings import allowlist, and not part of task state, diagnostics output or Pulse Sync.

Add IPC channels, preload methods and shared types for:

- Listing built-in authentication profiles and their field descriptors.
- Listing saved accounts with safe status metadata.
- Saving or replacing an account for a profile/origin.
- Removing an account.
- Testing an account by performing login and reporting success or a safe error message.
- Probing an LMS page URL.

Settings gets a new localized Accounts tab (or an equivalently clear section; the tab keeps credentials out of Tools clutter and makes auth prompts easy to link to). It lists each profile with credentials support, currently Classino, shows saved account state, fields for mobile and password, Save/Test/Remove actions, and short help text explaining that credentials stay encrypted on this device, are excluded from export/import, and that browser capture works without saved credentials. All strings are added in English, Persian, Japanese and Russian.

The Direct link tab never asks for credentials. When authentication is missing it links the user to Settings > Accounts.

### 4. Direct link probe and add flow

`window.pulse.probe` remains the direct HTTP probe. Add `probeLms(url)` returning a discriminated result:

- `ready`: profile id/name, title, host, available quality options, default quality, and whether a saved account was used.
- `auth-required`: profile name, host and a safe reason (missing account, invalid credentials, secure storage unavailable).
- `capture-required`: generic LMS page recognized but no profile matched, or profile resolution returned no usable stream while capture is still possible.
- `error`: network or unexpected failure that should show a retryable message.

In `AddDownloadModal` Direct link flow, `analyzeLink` checks `isLmsPageUrl(target)` first:

- If false, run the existing HTTP probe exactly as before.
- If true, call `probeLms` and render an LMS result card in the same Direct link tab. There are no new tabs.
- `ready` shows the title, quality selector chips with clear labels such as 360p (MD), 720p (HD), 1080p (FHD), and the default file name `<sanitized title>_<quality>`. The normal file name field remains editable. Submitting calls `addDownload` with `kind: 'lms'`, title, chosen quality, page URL, resource id and profile id, plus the normal folder, queue and schedule fields.
- `auth-required` shows the profile name, the reason, a button to open Settings on the Accounts tab and an action to open the page in the browser for capture.
- `capture-required` shows short steps: open the page in the browser, start playing the video, then use the Pulse extension to send the captured stream. It offers an Open in browser action and explains that extension integration must be enabled. The page URL itself is never submitted as an HTTP download.
- Submitting a recognized LMS page URL without a successful probe is blocked with guidance instead of saving an HTML page.

`addDownload` treats `kind: 'lms'` or LMS metadata as an LMS task, validates that the URL is either an LMS page with profile metadata or a captured stream URL, and stores the new `lms` metadata block on the task.

### 5. Browser extension capture fallback

Extend the existing media capture rather than adding a second extension mechanism.

- Keep current HLS and DASH capture. Add MP4 capture for responses with `video/mp4` content type or `.mp4` media URLs, with a small size/type guard and the existing per-tab list limit to avoid flooding the list with tiny clips.
- Extend the tracked media entry to keep the final request URL and page URL context needed for download. When sending a captured stream, include the page URL, referrer, stream URL, user agent and cookies for both the page origin and the stream origin when cookie sending is enabled.
- Mirror the LMS page URL recognition in the extension's shared helper. When the active tab is an LMS-like page, sending a captured stream marks the request as a native LMS capture (`kind: 'lms'`) rather than the existing yt-dlp media path. Non-LMS media capture keeps its current behavior.
- The extension popup shows HLS, DASH or MP4 badges and keeps the existing send-stream action. If the captured URL is a master HLS playlist, the native engine selects the best matching variant; if it is a variant or direct MP4, that URL is used directly.
- The browser bridge validates the message as before. It creates an LMS task with metadata marking it as `capture` and keeps the captured stream URL and task-scoped headers/cookies in the task, following the existing task header storage pattern. Captured tasks do not contain account passwords or API tokens.
- The existing browser add confirmation/auto-start flow applies to captured LMS tasks. The extension must still pass the bridge origin checks unchanged.

If the captured stream is encrypted or otherwise unsupported by the native engine, the task fails with a clear message explaining that this stream type is not supported. The existing VOD/yt-dlp path remains available for raw stream URLs pasted manually.

### 6. Native LMS download engine

Create `LmsEngine` in main and write it into the manager in the same style as the other engines. The task metadata includes:

- `profileId` (for example `classino` or `capture`).
- `pageUrl`, `host`, optional `resourceId`.
- Selected `quality` id and label.
- For capture tasks, `streamUrl`, `manifest` kind when known (HLS or MP4) and whether it came from capture.
- For progress state that should survive restarts, sidecar files next to the destination rather than large task JSON blobs.

Engine start and resume behavior:

- For profile tasks, resolve a fresh stream URL on every start or resume through the profile using the saved account. This avoids storing tokens or relying on an expired signed URL.
- For capture tasks, reuse the captured stream URL and task headers. If the server answers with expired/unauthorized responses, mark the task as needing a new capture and tell the user to play the page in the browser and send the stream again.
- Direct MP4 uses a `.pulse-part` file and Range resume. If a Range request with existing bytes returns HTTP 200, restart that file from byte zero like the reference script. Respect proxy and speed settings used by other downloads.
- HLS fetches playlists through the same network path and headers. It validates `#EXTM3U`, follows redirects for relative URL resolution, and resolves candidate variant URLs with `urljoin`, base URL plus path, and query-preserved variants, checking each candidate for a valid playlist like the reference script.
- Master playlist variant selection uses requested quality when possible (resolution/bandwidth metadata when present, plus the reference `_b(\d+)_` bitrate heuristic as a fallback) and chooses the highest variant for HD/FHD/720/1080 while using the lowest for MD/360. For capture tasks without a requested quality, choose the highest valid variant.
- Clear HLS media playlists are supported: MPEG-TS segments and fMP4 init segments via `#EXT-X-MAP` when present. AES-128, SAMPLE-AES, DRM and any encrypted playlist are detected and rejected with a clear unsupported error.
- Segments download with up to five attempts and linear backoff (3s, 6s, 9s, 12s), rejecting empty or truncated responses shorter than 188 bytes. Progress reports downloaded bytes and an estimated total from completed segments, finalized when the download completes.
- Pause aborts active work and leaves completed segment files and a small state sidecar. Resume re-resolves profile streams and refresh playlists; completed segments are reused when the playlist still matches, otherwise the HLS download restarts cleanly with a notice. Cancel stops and cleans temporary files when the task is removed with delete file.
- On completion, segments are concatenated into a temporary TS/stream file. If the app's resolved ffmpeg path exists, run `-y -i <temp> -c copy <final>.mp4` and keep the MP4 when it succeeds. If ffmpeg is missing or fails, keep a valid `.ts` file as the final destination and update the task file name/path. Direct MP4 stays `.mp4`.
- Default names are `<sanitized title>_<quality>` using the Classino separator rule (replace `/ \ : * ? " < > |` runs with `-`, trim, and fall back to a generated short name when no title exists). Existing file name collision handling must not overwrite files.

Manager integration:

- Construct and route `lms` tasks to `LmsEngine`.
- Stop the LMS engine or abort its controller on pause, cancel, remove and shutdown, consistent with other engines.
- `deleteFiles` removes LMS partial files and segment sidecar directories.
- `resumeWithUrl` remains limited to direct HTTP/podcast tasks; LMS tasks refresh their stream via profile or require fresh capture.
- `preparePulseSyncBundle` remains direct HTTP only.
- Usage records `kind: 'lms'` with the page host, and task category follows the final file extension.
- Update `media.ts` and `usage.ts` kind lists and all renderer switches/labels for task kind display, filters, detail panel and usage page.

### 7. Error and security behavior

- Never log or include passwords, bearer tokens, cookies or full authorization headers in diagnostics, toasts, task errors or usage data.
- API and media requests use the profile headers in memory. Captured task headers exist only for the captured stream task, as with current HTTP tasks.
- Auth errors distinguish missing account, invalid credentials, safeStorage unavailable and network failure.
- Unsupported HLS encryption/DRM is reported explicitly instead of producing a corrupt file.
- No part of this feature bypasses a site's account permission; it uses the user's own saved session/credentials or the user's own browser session.

### 8. Expected file touch points

- `src/shared/urls.ts`, `src/shared/types.ts`, `src/shared/ipc.ts`.
- New main modules under `src/main/lms/` for registry, Classino profile, HLS parsing, auth storage and engine.
- `src/main/manager.ts`, `src/main/ipc.ts`, `src/main/browserBridge.ts`, `src/main/media.ts`, `src/main/usage.ts`, `src/preload/index.ts`.
- Renderer: `AddDownloadModal.tsx`, `SettingsModal.tsx`, `i18n.ts`, `locales/{en,fa,ja,ru}.ts`, and kind-aware list/detail/usage/format components.
- Extension: `extension/shared.js`, `extension/background.js`, `extension/popup.js` and localized extension messages where new labels are needed.
- Tests: new focused test files registered in `scripts/run-tests.mjs` and `tsconfig.test.json` as required.

### 9. Test plan

Add failing tests first, then implement in thin increments:

1. Shared URL tests: Classino URL and UUID extraction, generic session/lesson page shapes across hosts, false-positive exclusions, batch exclusion, and existing URL helper behavior unchanged.
2. Classino profile tests with a mocked/local HTTP server: login payload and headers, token reuse, 401 re-login retry once, detail title extraction priority, quality extraction and quality mapping/fallback, watch endpoint payload and stream URL recursive extraction, login error messages.
3. HLS helper tests: master vs media playlist parsing, variant selection for each quality, `urljoin`/base/query candidate fallback, segment parsing, `EXT-X-MAP` handling and encrypted playlist rejection, segment minimum size and retry behavior through the engine with a local fixture server.
4. Name sanitizer tests: invalid character replacement, title fallback and `<title>_<quality>` assembly.
5. Auth store tests with injectable encrypt/decrypt functions: secrets never written plaintext, safeStorage unavailable refuses save, listing never returns the password, remove/update behavior, tokens not written to disk and no `~/.classino_dl_token` creation.
6. Export/import tests or factored helper tests: accounts are not in `Settings`, export omits account data, import allowlist rejects account keys.
7. LMS engine integration tests with a local fixture server and temp folders: direct MP4 download and Range resume including 200 restart, HLS segments download and concatenation, ffmpeg-unavailable `.ts` fallback, pause/cancel cleanup, and profile stream refresh on start/resume. Use an injected resolver/fetch path where needed so tests do not require live Classino credentials.
8. Extension/bridge tests or focused manual verification: LMS page detection, native LMS marker from extension, unchanged bridge origin checks and non-LMS stream behavior.

Verification commands: `npm test`, `npm run typecheck`, `npm run build`. Live authenticated Classino end-to-end verification depends on a real user account and is not available in the test environment; local fixture servers verify the API and media protocols.

### 10. Builder notes

- Keep profile-specific parsing pure and injectable so tests do not import Electron.
- Keep the engine responsible for media transfer and the profile responsible for site metadata and auth; do not put Classino-specific logic in the generic engine.
- Browser capture should remain opt-in through the extension's existing cookie and stream capture settings.
- No settings migration is needed for existing users; old tasks keep their current kinds and data.
