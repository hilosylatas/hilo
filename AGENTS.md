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

## Commands

- Install: `npm ci`
- Test: `npm test`
- Run the Mac side in its sandbox: `npm run mac`
- Typecheck: `npm run typecheck`
- Lint and check formatting: `npm run lint` (fix with `npm run format`)

## When unsure

Stop and ask, especially about anything touching keys, certificates or deployment.
