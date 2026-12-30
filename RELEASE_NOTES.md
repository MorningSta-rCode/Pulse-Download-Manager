<!-- release-version: 1.0.83 -->
## What's Changed

- **Local MCP access:** Pulse can now run an optional Model Context Protocol server on 127.0.0.1, with the default port 47831, a per-install bearer token, strict Host and Origin checks, and a stdio bridge for clients that need one. Fourteen tools inspect and manage downloads, queues, probes and usage while secrets stay redacted, the server is disabled by default, file deletion requires a separate opt-in, and a new MCP settings tab is translated in English, Persian, Japanese and Russian.
- **Protected course videos:** Paste links from Classino and similar course platforms in the Direct link tab to download protected session videos. Classino accounts are stored encrypted with the system keychain, and a browser capture fallback covers other sites. Resolved and captured MP4 or HLS streams support quality selection, pause, cancel and resume, with credentials left out of exports, task state and diagnostics.
- **Community and documentation:** Add a privacy policy in all four website languages, a contributing guide, a security policy, a code of conduct, and GitHub issue and pull request templates.
- **Testing:** Add unit and integration coverage for the LMS download flow and the local MCP server, bridge and tools.
