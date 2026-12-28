<!-- release-version: 1.0.82 -->
## ✈ What's Changed

- **Chrome Web Store fix:** the extension manifest no longer pins a public key, so the extension zip uploads to the Chrome Web Store; Pulse now derives the allowed extension origin from the installed extension ID and still validates the bridge handshake and the Firefox add-on ID.
- **Browser extensions:** optimized Chrome and Firefox builds with a new options UI, a Firefox environment panel, safer popup rendering with DOM builders, and translated interface strings in English, Persian, Japanese and Russian.
- **Download engine:** faster HTTP transfers with coalesced disk writes and no periodic fsync, safer redirect and Range handling that strips cross-origin auth headers and honors Retry-After, dynamic work stealing for lagging segments, and a sliced token bucket throttle.
- **Security:** torrent trackers, webseeds and .torrent fetches are guarded against private, loopback and metadata IP targets; Pulse Share validates LAN peer IP and port and pins TLS certificates with trust-on-first-use; renderer and browser prompt windows run sandboxed; Android disables allowBackup to protect cookies and settings.
- **Performance:** batched renderer task updates with memoized derivations, lazy-loaded non-English translations, minified builds with lazy-loaded views, a smaller application icon, macOS builds split into Arm64 and x64 packages, and Android ABI APK splits that cut the per-device APK size roughly in half.
- **Testing and CI:** new unit tests for the network guard and Pulse Share security, plus faster and more reliable pull request checks.
- **Downloads and docs:** refresh README download tables, website download links and release notes for the split macOS and Android packages.