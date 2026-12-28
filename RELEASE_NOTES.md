<!-- release-version: 1.0.81 -->
## ✨ What's Changed

- **Pulse Sync:** continue an unfinished direct HTTP download between desktop and Android over Pulse Share; only downloaded byte ranges move over the local network, every range is checksum-verified, origin validators are rechecked, and the receiver requests only the missing ranges.
- **Browser extension and prompt:** auto-start matching single-file downloads without a popup, filter links by extension, and optionally keep only the selected links.
- **Sidebar, queue and shortcuts:** organize tools into collapsible sections, add select-all, clear-selection and range selection shortcuts, bulk retry and schedule actions, and a free nightly queue preset.
- **Usage and UI:** add date range and hour-of-day filters with up to 366 days of history, plus updated translations across English, Persian, Japanese and Russian.
- **Security and storage:** allowlist imported settings, redact proxy credentials from exports, write state atomically with retry, reserve destination paths safely, and keep partial files sparse on Windows NTFS.
- **Testing and CI:** add desktop and Android unit tests for Pulse Sync and run them in pull request checks.
- **Downloads and docs:** refresh README download tables and release notes.
