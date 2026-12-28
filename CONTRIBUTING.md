# Contributing to Pulse Download Manager

Thanks for your interest in contributing to Pulse! 🎉 Pulse is a local-first,
open-source (GPL-3.0-or-later) download manager for Windows, macOS, Linux, and
Android, built with Electron, React, and TypeScript. Every contribution counts,
from a typo fix to a new feature.

Please read our [Code of Conduct](CODE_OF_CONDUCT.md) before participating.

## Ways to contribute

- 🐛 **Report bugs** using the [bug report template](.github/ISSUE_TEMPLATE/bug_report.yml)
- 💡 **Request features** using the [feature request template](.github/ISSUE_TEMPLATE/feature_request.yml)
- 🌍 **Improve translations** (English, Persian, Japanese, Russian are supported)
- 📖 **Improve documentation**
- 🔧 **Fix bugs or implement features** and open a pull request

For security vulnerabilities, please do **not** open a public issue. See our
[Security Policy](SECURITY.md).

## Development setup

Requirements: a recent [Node.js](https://nodejs.org/) LTS and npm.

```bash
git clone https://github.com/TheGreatAzizi/Pulse-Download-Manager.git
cd Pulse-Download-Manager
npm install
npm run dev
```

Useful scripts:

| Command | What it does |
| --- | --- |
| `npm run dev` | Run Pulse in development mode |
| `npm run typecheck` | Type-check the main and renderer code |
| `npm test` | Run the test suite |
| `npm run build` | Build the app |
| `npm run dist:win` / `dist:mac` / `dist:linux` | Package for a platform |

## Making changes

1. **Fork** the repository and create a branch from `main`
   (e.g. `fix/resume-download`, `feat/new-queue-option`).
2. Make your change. Keep it focused: one fix or feature per pull request.
3. Run `npm run typecheck` and `npm test` and make sure both pass.
4. Test manually when the change touches downloading, the browser extension,
   Pulse Sync/Share, torrents, or the UI.
5. Open a pull request and fill in the template. Link the related issue if
   there is one.

## Guidelines

- **Local-first stays local-first.** Pulse has no accounts and does not send
  user data anywhere. Changes must not add tracking, telemetry, or cloud
  requirements.
- **Security matters.** Downloads come from untrusted sources. Validate URLs,
  redirects, file paths, and archive contents; never execute downloaded files
  automatically.
- Match the existing code style (TypeScript, React function components).
- Keep user-facing text translatable and add new strings to every language
  file you can; English at minimum.
- Avoid adding new dependencies unless they are clearly needed. Explain why in
  the pull request.
- Do not commit secrets, tokens, or personal data.

## Commit messages

Write clear, imperative commit messages, for example:

```
fix: resume HTTP downloads after redirect
feat: add auto-start rules for queues
docs: update installation instructions
```

## Reporting bugs

Use the bug report template and include your Pulse version, operating system,
steps to reproduce, and what you expected to happen. Screenshots and logs help
a lot. Please remove any personal information (tokens, private URLs) before
posting.

## Questions

Open an issue with the question template, or start a discussion if enabled.
Please search existing issues first to avoid duplicates.

Thank you for helping make Pulse better! 💜
