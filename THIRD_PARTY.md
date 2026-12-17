# Third-party notices

The MIT license in [LICENSE](LICENSE) applies to Terra’s original code. Dependencies retain their own copyright notices and license terms.

- [The bundled Markdown renderer](src/markdown-vendor.js) includes the upstream notices and license texts for markdown-it 14.3.4, mdurl 2.1.0, uc.micro 2.1.0, entities 4.5.0, linkify-it 5.0.4, punycode.js 2.3.1 and highlight.js 11.13.0. Preserve these notices with the bundle.
- [The Android build](mobile/build.mjs) copies the installed React, React DOM and Scheduler licenses into `assets/NOTICES.txt`.
- [Cargo.lock](src-tauri/Cargo.lock) records Rust dependencies including Tauri and rusqlite. The [desktop](package-lock.json), [Android](mobile/package-lock.json) and [relay](relay/package-lock.json) npm lockfiles record build and runtime dependencies. Review the installed packages’ terms before redistributing a build.
- Codex, Claude Code, Android, macOS and Cloudflare are names of their respective owners. Their software, accounts and services are separate from this project.
