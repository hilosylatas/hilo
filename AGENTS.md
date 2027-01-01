# AGENTS.md

Standing rules for any coding agent working in this repo. Read `docs/protocol.md` first, and [lata's design doc](https://github.com/hilosylatas/lata/blob/main/docs/design.md) for the why.

## What this is

`hilo` makes [lata](https://github.com/hilosylatas/lata) reachable from the cloud. It has two halves that run in different places:

- **Relay** (`src/relay/`): a public server that forwards encrypted connections by hostname.
- **Mac side** (`src/mac/`, `src/connector/`, `src/front/`): dials out to the relay, ends TLS on the Mac, and signs the user in. It runs in the sandbox in `sandbox/front.sb`. `src/mac/start.ts` stays outside it, and starts both the front end and lata, joined by a pipe.

`src/wire/` is the protocol they share.

## Hard rules

1. **The relay never decrypts.** It must not hold a TLS key or certificate for a Mac's hostname, or gain a way to get one.
2. **Never log** message content, request bodies, tokens or keys. The relay logs only hostnames, IP addresses, timing and byte counts.
3. **The Mac accepts no inbound connections.** Everything arrives through a connection the Mac opened. That includes local sockets: other programs on the Mac must not be able to reach lata.
4. **Everything from the network is hostile.** Bound every size, count and wait. Parse strictly, and close the connection on anything unexpected.
5. **Protocol changes start in `docs/protocol.md`.** Breaking changes need a new version number.
6. **Tests use Let's Encrypt's staging service or none**, never production.

## Stack and conventions

- TypeScript, ESM, run directly by Node 26. No build step.
- Keep dependencies few. Every new one needs a one-line justification in the PR or commit message.
- Small, focused modules. Comments say why, not what.

## Wording

- What the sign-in pages say is in `src/front/locales/`, as whole sentences with `{{placeholders}}`. Never put a sentence together from pieces. A key is the file that uses it, then a name: `t("pages.approve")` in `pages.ts`. Use `sentence()` for a value that needs its own element.
- Give each key a note in `notes.json`, and follow the [glossary](https://github.com/hilosylatas/.github/blob/main/docs/glossary.md).
- The language is the one that lata uses: `LATA_LANGUAGE`, or else the Mac's, never the browser's. To the user, these pages, lata's questions and etiqueta are one thing. The server translates everything. The page's script has no wording of its own.
- A `TextError` has a key for the pages, and the same message in English for everything else. Answers to agents, logs and the terminal stay in English.
- The language must never change what gets signed, or who is allowed in.
- Add a language to `src/front/i18n.ts` only once a fluent speaker has checked it, and say in `docs/connect-agents.md` which languages the pages have.
- If you change what an English text means, change every translation in the same pull request. List each changed translation in its description, so that a fluent speaker can check it.

## Commands

- Install: `npm ci`
- Test: `npm test`. The tests of the pages in Chrome are skipped if it isn't installed.
- List a translation to check: `npm run translations -- es`
- Run the Mac side in its sandbox: `npm run mac`
- Typecheck: `npm run typecheck`
- Lint and check formatting: `npm run lint` (fix with `npm run format`)

## When unsure

Stop and ask, especially about anything touching keys, certificates or deployment.
