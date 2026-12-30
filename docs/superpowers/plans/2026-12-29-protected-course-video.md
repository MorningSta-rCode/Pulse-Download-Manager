# Protected course video implementation plan

Design source: `docs/superpowers/specs/2026-12-29-protected-course-video-design.md`

Work test-first with small commits or checkpoints. Do not edit the README files, tags, or open pull requests. New docs and UI copy must not use em dash or en dash characters or double percent signs.

## Task 1: Shared LMS recognition and contracts

Files:
- `src/shared/urls.ts`
- `src/shared/types.ts`
- `src/shared/ipc.ts`
- `tests/lms-urls.test.ts`
- `tsconfig.test.json`
- `scripts/run-tests.mjs`

1. Add a failing test covering:
   - Classino URL `https://panel.classino.com/my-courses/sessions/<uuid>/video` returns `{ host: 'panel.classino.com', resourceId: '<uuid>', profileHint: 'classino' }`.
   - Generic shapes on other hosts: `/courses/sessions/abc123/video`, `/lessons/lesson_42/watch`, `/session/1234/play`, `/lessons/abcd`.
   - Query strings and fragments are ignored.
   - False positives: `/sessions/abc/video.mp4`, `/sessions/abc`, `/sessions/ab`, `/file/session/abc123.txt`, non-http URLs, malformed URLs.
   - `isDirectBatchUrl` is false for every recognized LMS page and unchanged for ordinary URLs.
   - Existing `manifestKind`, `isVideoPlatformUrl`, `scanClipboardUrls`, and `expandUrlPattern` behavior stays unchanged.
2. Add exact shared types before implementation compiles:
   ```ts
   export interface LmsPageInfo {
     host: string
     resourceId?: string
     profileHint?: string
   }

   export interface LmsTaskMeta {
     profileId: string
     pageUrl: string
     host: string
     resourceId?: string
     quality?: string
     qualityLabel?: string
     streamUrl?: string
     manifest?: 'hls' | 'mp4'
     captured?: boolean
     capturedAt?: number
   }

   export interface LmsAuthField {
     key: string
     type: 'text' | 'password'
     autocomplete: string
     labelKey: string
   }

   export interface LmsAuthProfile {
     id: string
     name: string
     origins: string[]
     fields: LmsAuthField[]
   }

   export interface LmsAccountSummary {
     id: string
     profileId: string
     origin: string
     displayId: string
     updatedAt: number
   }

   export interface LmsAccountInput {
     profileId: string
     origin?: string
     fields: Record<string, string>
   }

   export interface LmsQualityOption {
     id: string
     label: string
   }

   export type LmsProbeResult =
     | {
         status: 'ready'
         profileId: string
         profileName: string
         host: string
         resourceId: string
         title: string
         pageUrl: string
         qualities: LmsQualityOption[]
         defaultQuality: string
         usedSavedAccount: boolean
       }
     | { status: 'auth-required'; profileId: string; profileName: string; host: string; reason: 'missing-account' | 'invalid-credentials' | 'secure-storage-unavailable' | 'network'; message: string }
     | { status: 'capture-required'; profileId?: string; host: string; pageUrl: string; message: string }
     | { status: 'error'; host: string; message: string }

   export interface LmsAccountTestResult {
     ok: boolean
     message: string
   }
   ```
   Extend `TaskKind` with `'lms'`, add `lms?: LmsTaskMeta` to `DownloadTask`, add `lms?: { profileId: string; pageUrl: string; host: string; resourceId?: string; quality?: string; qualityLabel?: string; streamUrl?: string; manifest?: 'hls' | 'mp4'; captured?: boolean }` to `AddDownloadInput`, and add `kind?: 'auto' | 'http' | 'youtube' | 'vod' | 'lms'`.
3. Add IPC channels in `src/shared/ipc.ts`: `probeLms`, `lmsProfiles`, `lmsAccounts`, `lmsSaveAccount`, `lmsRemoveAccount`, `lmsTestAccount`.
4. Implement `lmsPageInfo` and `isLmsPageUrl` in `src/shared/urls.ts`, call `lmsPageInfo` from `isDirectBatchUrl`.
   Classino regex: host `panel.classino.com`, path `/my-courses/sessions/<uuid>` with optional `/video`, UUID `[0-9a-f]{8}-[0-9a-f-]{27,}`. Match case-insensitive.
   Generic matcher: split pathname, find `sessions|session|lessons|lesson` followed by `[A-Za-z0-9_-]{4,}`, optionally followed by `video|watch|play`, and nothing further. Reject paths whose last segment has a file extension.
5. Register `tests/lms-urls.test.ts` in the test runner and include `src/shared/urls.ts` in `tsconfig.test.json`, or add the needed pure sources to the test tsconfig.
6. Run `npm test` and confirm the new tests pass and old tests still pass.

## Task 2: Names, HLS helpers, and pure Classino profile

Files:
- `src/main/lms/names.ts`
- `src/main/lms/hls.ts`
- `src/main/lms/classino.ts`
- `src/main/lms/types.ts`
- `tests/lms-names.test.ts`
- `tests/lms-hls.test.ts`
- `tests/lms-classino.test.ts`

1. Write failing tests first for names:
   - `sanitizeLmsTitle('a/b\\c:d*e?f"g<h>i|j')` becomes `a-b-c-d-e-f-g-h-i-j`.
   - Empty or whitespace title yields a generated short name matching `^classino-[a-z0-9]{8}$` when no prefix is passed.
   - `buildLmsFileName(title, quality)` returns `<safe>_<quality>` and fallback `<fallback>_<quality>`.
2. Write failing HLS helper tests:
   - `parseHlsPlaylist` rejects text without `#EXTM3U`.
   - Master playlist with `#EXT-X-STREAM-INF` parses bandwidth, resolution height and resolved URLs.
   - Media playlist parses segments, `#EXT-X-MAP` URI, and ignores comments.
   - Any `#EXT-X-KEY` with method other than `NONE`, `#EXT-X-SESSION-KEY`, or DRM key format throws `HlsUnsupportedError` with code `encrypted`.
   - `selectHlsVariant` picks lowest for `360`/`MD` and highest for `720`/`HD`/`1080`/`FHD` or when no quality is given. Use resolution height when present, bandwidth otherwise, and `_b(\d+)_` URL heuristic as fallback.
   - `hlsVariantCandidates` returns resolved URL, base plus path, and query-preserving variants in stable deduplicated order.
   - Segment URL resolution uses `new URL(line, baseUrl)` so query strings and redirect hosts are preserved.
3. Implement `src/main/lms/types.ts` with pure interfaces:
   ```ts
   export type LmsFetch = (url: string, init?: RequestInit) => Promise<Response>

   export interface LmsProfileContext {
     origin: string
     resourceId: string
     pageUrl: string
     fields: Record<string, string>
     fetch: LmsFetch
     signal?: AbortSignal
   }

   export interface LmsStreamResolution {
     url: string
     headers: Record<string, string>
     manifest: 'hls' | 'mp4'
   }

   export interface LmsResolvedSession {
     title: string
     qualities: Array<{ id: string; label: string }>
     defaultQuality: string
     stream: LmsStreamResolution
   }

   export interface LmsProfile {
     id: string
     name: string
     origins: string[]
     fixedOrigin: boolean
     fields: LmsAuthField[]
     match(raw: string): { origin: string; resourceId: string; pageUrl: string } | null
     login(ctx: { origin: string; fields: Record<string, string>; fetch: LmsFetch; signal?: AbortSignal }): Promise<{ ok: true; token: string } | { ok: false; reason: 'invalid-credentials' | 'network'; message: string }>
     probe(ctx: LmsProfileContext): Promise<{ title: string; qualities: Array<{ id: string; label: string }>; defaultQuality: string }>
     resolveStream(ctx: LmsProfileContext & { quality: string }): Promise<LmsStreamResolution>
   }
   ```
   Add small pure helpers shared by tests: `findUrlsDeep`, `findTitleDeep`, `extractClassinoQualities`, `mapQuality` with mapping `360` to `MD`, `720` to `HD`, `1080` to `FHD`, and fallback to first available quality.
4. Write failing Classino profile tests using an injected local HTTP fixture server:
   - Login sends POST `/auth/login/password` with JSON mobile/password and required headers.
   - Token is cached in memory and reused between detail and watch calls.
   - A 401 clears the token and retries login once; second 401 reports invalid credentials.
   - Missing token in login response is an error.
   - Detail title priority is `title`, then `name`, then `session_title`, then `class_session_title` before descending.
   - Qualities include only resources with `type === 'CLASS_SESSION_VIDEO'` and a truthy `quality`.
   - Watch endpoint payload is `{"class_session_id":"<id>","quality":"<mapped>"}` and stream URL is recursively extracted from `http` strings containing `.m3u8`, `.mp4`, `.smil`, or `type=m3u8`.
   - Fallback to first quality when the requested one is absent.
5. Implement `src/main/lms/classino.ts` without Electron imports. Default fetch can be `globalThis.fetch` or an injected `proxiedFetch` from the caller. Login token cache lives inside a profile factory or auth session object, not written to disk.
6. Register tests and run `npm test`.

## Task 3: Secure account store and settings export/import boundary

Files:
- `src/main/lms/accounts.ts`
- `src/main/lms/registry.ts`
- `tests/lms-accounts.test.ts`
- `tests/lms-export.test.ts`

1. Write failing tests with injected encryption functions:
   - Saving writes a record whose file text contains no plaintext password, username, token, or mobile number.
   - `isEncryptionAvailable` false refuses save with a clear error and writes nothing.
   - Listing returns `LmsAccountSummary` with `displayId` and never the password or fields.
   - Saving again for the same `profileId + origin` replaces fields and preserves one account.
   - Removing deletes the record and cannot list it.
   - Decrypt failure is a safe error and never falls back to plaintext.
   - Token cache invalidation methods clear memory tokens and never create or touch `~/.classino_dl_token`.
2. Implement an injectable store:
   ```ts
   export interface LmsCrypto {
     isEncryptionAvailable(): boolean
     encryptString(value: string): Buffer
     decryptString(value: Buffer): string
   }

   export class LmsAccountStore {
     constructor(filePath: string, crypto: LmsCrypto | null, profiles: LmsProfile[])
     list(): LmsAccountSummary[]
     getFields(profileId: string, origin: string): Record<string, string> | null
     save(input: LmsAccountInput): Promise<LmsAccountSummary>
     remove(profileId: string, origin: string): Promise<void>
   }
   ```
   File shape: `{ version: 1, accounts: Array<{ id, profileId, origin, updatedAt, encrypted: string }> }` where `encrypted` is base64 of `encryptString(JSON.stringify(fields))`. Write atomically. Use `safeStorage` adapter only in Electron wiring, never in the pure store.
   Add `invalidateToken(profileId, origin)` on the Classino profile and an in-memory token map; account save/remove/test failure calls invalidation.
3. Write failing export/import boundary tests by factoring a helper or testing the existing allowlist/serialization functions. Export data must not include any `lmsAccounts`, account, password, token, or encrypted blob keys. Import allowlist rejects those keys. `Settings` contains no account fields.
4. Implement the registry `src/main/lms/registry.ts` exposing built-in profile descriptors and lookup by id/hint. Register Classino only.
5. Run `npm test`.

## Task 4: Native LMS engine

Files:
- `src/main/lms/engine.ts`
- `src/main/lms/engineHelpers.ts`
- `tests/lms-engine.test.ts`

1. Define engine contracts matching existing engines:
   ```ts
   export interface LmsResolver {
     resolve(task: DownloadTask, signal: AbortSignal): Promise<{
       url: string
       headers: Record<string, string>
       manifest: 'hls' | 'mp4'
     }>
   }

   export interface LmsEngineOptions {
     fetch?: LmsFetch
     resolveFfmpeg?: () => string | null
     retryDelaysMs?: number[]
     segmentMinBytes?: number
   }

   export class LmsEngine {
     constructor(host: EngineHost, resolver: LmsResolver, options?: LmsEngineOptions)
     start(handle: TaskHandle, resume: boolean): Promise<void>
   }
   ```
   `LmsResolver` refreshes profile streams on every start/resume and returns captured headers for capture tasks. `LmsEngine` writes sidecars:
   - Direct MP4: `<final>.pulse-part`, optional `<final>.pulse-meta` if needed.
   - HLS: `<base>.pulse-hls/state.json` and `segment-00000.ts` style files.
2. Write failing integration tests with local HTTP fixture servers and temp folders:
   - Direct MP4 downloads, reports progress, final path `.mp4`.
   - Resume with existing partial sends `Range: bytes=<n>-` and appends 206 bytes.
   - Server returning 200 to a Range request restarts from byte zero.
   - HLS master selection uses requested quality (`360`/`MD` lowest, `720`/`HD`/`1080`/`FHD` highest, capture with no quality highest).
   - Media playlist segments download with retry on `<188` byte truncated body and succeed on a later attempt; test delays are injectable and short.
   - `#EXT-X-MAP` init segment is written before media segments.
   - Encrypted playlist fails with a clear unsupported message and no final file.
   - Pause aborts and keeps completed segments plus state sidecar; resume reuses segments when playlist matches and restarts when playlist changes.
   - Missing ffmpeg keeps valid concatenated `.ts` and updates task file name/path; available fake ffmpeg command produces `.mp4`.
   - Capture task receiving 401/403 sets `linkExpired` and a capture-again error, without resolving a profile.
   - Profile task refreshes stream on each start/resume through the resolver.
   - Cancel/remove cleanup removes partial and HLS temp directories when requested.
3. Implement MP4 range resume with `proxiedFetch` through an injectable fetch default, obeying abort signal, using `.pulse-part`, setting `Content-Length`/`Range`, and handling 200 restart, 416, redirects, and non-2xx errors.
4. Implement HLS flow:
   - Fetch playlist through fetch helper with profile/captured headers and redirects resolved. Validate `#EXTM3U`.
   - Master: select variant, try `hlsVariantCandidates` until a candidate returns valid `#EXTM3U`, recurse media once.
   - Reject encryption through parser before writing any segment.
   - Segment download with up to 5 attempts and delays 3000, 6000, 9000, 12000 ms default; skip files whose size is at least 188 bytes on resume; write atomically.
   - Concatenate in playlist order into `<base>.ts.tmp`; if ffmpeg path resolves and exists, run `-y -i <tmp> -c copy <final>.mp4`, keep mp4 on success; otherwise move temp to final `.ts` and update task fileName/filePath.
   - State sidecar stores playlist URL, selected quality, segment count, playlist hash and map presence. Reuse only when playlist identity matches.
   - Progress: downloaded bytes of completed segments plus current segment bytes; estimated total scaled from completed count when total unknown, final size at completion.
5. Use existing host/throttle helpers where possible. Keep task metadata free of profile tokens and passwords.
6. Run `npm test`.

## Task 5: Manager, probe, and IPC wiring

Files:
- `src/main/manager.ts`
- `src/main/ipc.ts`
- `src/main/media.ts`
- `src/main/usage.ts`
- `src/preload/index.ts`
- `src/main/store.ts` if reset/cleanup support is needed
- `tests/lms-manager.test.ts` where practical

1. Add failing tests for manager routing/pure helpers where Electron can be avoided, or extract pure routing helpers so URL recognition and probe result classification are testable:
   - `addDownload` treats `kind: 'lms'` and LMS metadata as task kind `lms`.
   - LMS page URL accepted with valid profile metadata or captured stream; invalid URL or recognized LMS page without metadata is rejected with guidance.
   - `resumeWithUrl` rejects LMS tasks.
   - `preparePulseSyncBundle` remains direct HTTP only.
   - Usage host uses LMS page host.
2. Add `LmsEngine` field and resolver in `DownloadManager`:
   - Construct `LmsAccountStore` with `join(app.getPath('userData'), 'lms-accounts.json')` and Electron `safeStorage` adapter.
   - Resolver: for `profileId === 'capture'` return stored `streamUrl`, `headers`, and `manifest`; if missing throw capture-again error. For real profiles, require saved fields by profile/origin, call profile `resolveStream` with `proxiedFetch`, return URL, headers, manifest. Never store returned auth headers on the task; only capture task headers are persisted.
   - Register Classino token invalidation into account store operations.
   - Profile tasks store only page URL, resource id, profile id and quality metadata.
3. Implement `probeLms(url): Promise<LmsProbeResult>`:
   - If not LMS, return error (renderer only calls for LMS).
   - If generic match without profile, or profile hint mismatch, return `capture-required`.
   - For profile: require account fields. Missing account returns `auth-required` with `missing-account`; storage unavailable returns `secure-storage-unavailable`; invalid login returns `invalid-credentials`; network errors return `auth-required` with `network` or `error`.
   - Call profile `probe`; when no usable stream exists return `capture-required` when capture is possible.
   - Return qualities with labels (`360p (MD)`, etc.) and default quality (`360` if present, else first).
4. Fix `startTask`, retry/scheduling, pause/cancel/remove/shutdown to route `task.kind === 'lms'` to `LmsEngine` and controllers. Update `stopTask`/cleanup paths consistently.
5. `deleteFiles` removes LMS partial files, `.pulse-meta`, `.pulse-hls`, temp TS files, and final output using task `filePath`/`fileName`.
6. Update `usageHostOf` for LMS: use page host from `task.lms.host` or URL host; update `TaskKind` arrays in `media.ts` and `usage.ts` to include `lms`.
7. Register IPC handlers in `src/main/ipc.ts`:
   - `IP.probeLms` calls `manager.probeLms`.
   - `IP.lmsProfiles` returns built-in `LmsAuthProfile[]`.
   - `IP.lmsAccounts` lists safe summaries.
   - `IP.lmsSaveAccount` saves and returns safe summary.
   - `IP.lmsRemoveAccount` removes.
   - `IP.lmsTestAccount` tests login, invalidates tokens, returns safe `LmsAccountTestResult` without echoing secrets.
   - Keep settings export/import exclusions and diagnostics free of account secrets.
8. Expose preload methods matching the new `PulseAPI` methods. Update `src/preload/index.d.ts` if it exists.
9. Run `npm run typecheck` and `npm test`.

## Task 6: Browser extension and bridge capture

Files:
- `extension/shared.js`
- `extension/background.js`
- `extension/popup.js`
- extension locale files if labels are added
- `src/main/browserBridge.ts`
- `tests/lms-capture.test.ts` for pure helpers if feasible

1. Add failing tests for extension shared helpers if they can be loaded into Node, or for a small extracted pure pattern used by both extension and bridge:
   - LMS page URL recognition mirrors shared generic/Classino shape (keep a small independent regex in extension shared).
   - Media capture classifies `.mp4`/`video/mp4` as `mp4` while keeping HLS and DASH.
   - Tiny MP4 capture guard rejects clips below a small threshold (for example 100 KB) and non-video responses.
   - LMS active tab marker maps stream capture to `kind: 'lms'`; non-LMS keeps existing `kind: 'vod'`/stream behavior.
2. Update `extension/shared.js`:
   - Add `isLmsPageUrl` and expose it.
   - Add MP4 media kind detection with size/type guard where response metadata is available.
3. Update `extension/background.js`:
   - Record MP4 responses with URL, page URL, referrer, tab URL and content type/size when available; retain per-tab limit and load/persist validity for `hls`, `dash`, `mp4`.
   - In `sendMedia`, include page URL, referrer, stream URL, user agent and cookies for both page origin and stream origin when cookie sending is enabled. Do not include credentials from account store.
   - If active tab URL is an LMS page, send bridge capture request marked `kind: 'lms'` with metadata `{ pageUrl, host, streamUrl, manifest }`; otherwise preserve current behavior.
   - Keep extension origin checks and bridge handshake unchanged.
4. Update `extension/popup.js` to display HLS, DASH, and MP4 badges and send captured entries through existing action.
5. Update `src/main/browserBridge.ts` validation and task creation:
   - Accept captured LMS stream messages only for valid http(s) stream URLs and LMS page or stream context; reject unknown kinds safely.
   - Create task with `kind: 'lms'`, `lms: { profileId: 'capture', pageUrl, host, streamUrl, manifest, captured: true }`, task-scoped headers and cookie header/cookieJar following existing HTTP pattern. Do not persist account secrets.
   - Keep existing browser prompt/auto-start flow and bridge origin verification untouched.
6. Run extension syntax checks if available (`node --check extension/*.js`) and `npm test`.

## Task 7: Renderer Direct link flow, Settings Accounts, and translations

Files:
- `src/renderer/src/components/AddDownloadModal.tsx`
- `src/renderer/src/components/SettingsModal.tsx`
- `src/renderer/src/state.tsx` as needed
- `src/renderer/src/i18n.ts`
- `src/renderer/src/locales/{en,fa,ja,ru}.ts`
- renderer components listing task kinds, filters, details, usage, task kind labels
- `src/renderer/src/components/UsagePage.tsx` and related kind helpers

1. Add missing i18n strings in all four locales for:
   - LMS task kind labels (course video / protected course video).
   - Direct link LMS result states: probing, ready, auth required, capture required, error, quality label, open in browser, open Settings Accounts, extension required instructions.
   - Settings Accounts tab: title, description, saved account status, mobile/username labels, password label, Save, Test, Remove, test success/failure, secure storage unavailable, password re-entry note, export/import exclusion note, browser capture works without saved credentials.
   - Engine errors: missing account, invalid credentials, capture again, unsupported encrypted stream, network failure.
   Use natural translations in fa, ja, ru; no em dash, en dash, or double percent signs.
2. Update `AddDownloadModal.tsx`:
   - Import `isLmsPageUrl`, `LmsProbeResult`.
   - In `analyzeLink`, if target is LMS call `window.pulse.probeLms(target)` instead of `window.pulse.probe`; otherwise keep existing flow identical.
   - Render LMS result card inside Direct link tab only:
     - `ready`: title, quality chips with labels, editable file name defaulting to sanitized `<title>_<quality>`, Submit calls `addDownload` with `kind: 'lms'` and `lms` metadata plus normal folder/queue/schedule fields.
     - `auth-required`: show profile name and safe reason, button to open Settings on Accounts tab, button to open page externally for capture.
     - `capture-required`: show short steps and open in browser button.
     - `error`: retryable error message.
   - Block submission of recognized LMS URL without a successful probe with guidance instead of falling through to HTTP add.
   - Support opening Settings on Accounts tab via app state (for example `openSettings('accounts')` or a new state flag) without disturbing existing Settings callers.
3. Update `SettingsModal.tsx` and app state:
   - Add `accounts` tab with icon and localized label.
   - Load profiles and saved accounts via preload; render one section per profile with field descriptors, saved status display id, inputs for each field, Save, Test, Remove actions.
   - Save/test handle errors safely; show toast/inline message; clear password input after save/test; show requirement to re-enter password on edit.
   - Show short help text: encrypted on this device, excluded from export/import, browser capture works without saved credentials.
   - Allow Settings modal to open directly on the Accounts tab when invoked from Add download auth-required action.
4. Update task kind switches and labels across list/detail/filter/usage components so `lms` displays course video icon/label and is filterable/counted. Search renderer for `TaskKind`, `kind ===`, `KINDS`, `'podcast'` arrays and cover all switches.
5. Run `npm run typecheck`, `npm run build`, and `npm test`.

## Task 8: End-to-end verification and cleanup

1. Run `npm test`, `npm run typecheck`, and `npm run build` fresh after all edits.
2. Check new and modified docs/UI strings for forbidden em dash, en dash, and double percent signs.
3. Run `git diff --check` and inspect status. Confirm README files, tags, and PR branches untouched.
4. Verify extension JS with `node --check extension/shared.js extension/background.js extension/popup.js` (run individually if CLI differs).
5. Verify bridge origin checks remain logically unchanged and settings export/import tests pass.
6. Commit only after all checks pass. Do not push unless requested. Report live Classino authenticated verification as still requiring a real account, and list fixture-tested behaviors.

## Verification commands

- `npm test`
- `npm run typecheck`
- `npm run build`
- `git status --short`
- `git diff --check`

## Open validation input

Ask the user for a real sample link from another similar LMS site after the Classino path is working so a second profile can be added with fixture tests. Ask for live Classino end-to-end confirmation only when the user is ready to test with their own account.
