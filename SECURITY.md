# Security Policy

## Supported Versions

Security fixes are applied to the latest release of Pulse Download Manager.
Please update to the newest version before reporting an issue, as it may
already be fixed.

| Version | Supported |
| ------- | --------- |
| Latest release (1.0.x) | ✅ |
| Older releases | ❌ |

## Reporting a Vulnerability

Pulse handles untrusted input by design: download URLs, redirects, torrents,
archives, browser-extension messages, and local-network sync/share traffic.
If you find a security vulnerability, please report it privately so it can be
fixed before it is publicly disclosed.

**Please do not open a public GitHub issue for security vulnerabilities.**

Instead, use GitHub's private vulnerability reporting:
**Security tab → Report a vulnerability**
(https://github.com/TheGreatAzizi/Pulse-Download-Manager/security/advisories/new)

When reporting, please include:

- A clear description of the vulnerability and its impact
- Steps to reproduce, or a proof of concept
- The Pulse version and operating system you tested on
- Any suggested fix, if you have one

## What to expect

- We will acknowledge your report as soon as possible.
- We will investigate and keep you updated on the fix.
- Once a fix is released, we are happy to credit you in the release notes
  unless you prefer to remain anonymous.

## Scope

In scope: the Pulse desktop app, Android app, and browser extensions in this
repository, including the download engine, torrent handling, Pulse Sync/Share,
and update/installation flow.

Out of scope: vulnerabilities in third-party websites or files you download
with Pulse, and issues that require an already-compromised device or physical
access to an unlocked machine.

Thank you for helping keep Pulse users safe. 🔒
