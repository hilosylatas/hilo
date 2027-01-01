# Configuration

## Choosing what agents can read

`lata` enforces these limits itself, so breaking into the front end doesn't lift them. Set them in `hilo`'s LaunchAgent, which passes them to `lata`. Settings for `lata` elsewhere, such as in an MCP client on your Mac, don't apply here. `lata`'s [Configuration](https://github.com/hilosylatas/lata/blob/main/docs/configuration.md) and [Privacy and security](https://github.com/hilosylatas/lata/blob/main/docs/privacy-and-security.md#remote-access) docs describe them in full.

- **Chats:** `LATA_ALLOW_CHATS` is required: a list, or `all`. `LATA_DENY_CHATS` hides specific chats.
- **Unknown senders** are always withheld. Agents see the arrival of a message, but not the message itself.
- **History:** defaults to the last 7 days (`LATA_REMOTE_HISTORY_DAYS`).
- **Calls:** defaults to 120 invocations per hour (`LATA_REMOTE_CALLS_PER_HOUR`).
- Agents can't change filters or allowed recipients. They can ask you to [allow a sender](https://github.com/hilosylatas/lata/blob/main/docs/configuration.md#allow-a-sender) who wrote recently, but only you can do it, on your phone or the Mac.

## Allowing agents to send messages

Agents cannot send messages through hilo unless you set `LATA_SEND` to `on` in `hilo`'s LaunchAgent. This lets **every** connected agent send, including ones you connected earlier only to read. Check them first with `npm run access -- list`. Read [how to turn it on](https://github.com/hilosylatas/lata/blob/main/docs/configuration.md#let-cloud-agents-send) and review [remote access risks](https://github.com/hilosylatas/lata/blob/main/docs/privacy-and-security.md#remote-access).

lata requires approval before sending a message except in the following circumstances:
1. When you have explicitly allowed every recipient, with `npm run recipients -- allow` in the `lata` folder. `LATA_ALLOW_CHATS` does not do this: it only limits which chats agents can read and reply to
2. When replying to someone you know (a contact or allowed sender), once, within `LATA_SEND_REPLY_DAYS` (default 7) of their message, and only if neither you nor an agent has answered since

There is also an hourly limit on messages that can be sent (`LATA_SEND_PER_HOUR`). Once you reach this limit you can approve resetting the count to allow more messages through.

To turn sending off, remove `LATA_SEND` from `hilo`'s LaunchAgent and [load it again](setup.md). `lata` then cancels messages that cloud agents asked for and that haven't been sent. Agents on your Mac have their own `LATA_SEND` setting.

## Searching the certificate logs

`hilo` [checks the public certificate logs](privacy-and-security.md#checking-for-other-certificates) with SSLMate's Certificate Search API. SSLMate allows a limited number of searches without an account, for personal or evaluation purposes. For other use, or if it refuses your searches, get an API key for its [Certificate Search API](https://sslmate.com/pricing/ct_search_api). That is separate from Cert Spotter, its monitoring service.

```sh
npm run certificates -- key          # asks for the key, and saves it
npm run certificates -- key remove
```

`hilo` uses a new key from the next check on, without a restart. If SSLMate refuses the key, `hilo` doesn't search without it, and `npm run certificates` says so.

## Settings

| Variable (Mac) | Purpose |
| --- | --- |
| `HILO_HOST` | The hostname clients use |
| `HILO_RELAY` | The relay's address, with its Mac port |
| `HILO_ACME` | `staging` (default) or `production` |
| `HILO_CLAUDE_CODE` | `on` lets Claude Code ask for access. Default `off` |
| `HILO_LATA` | Your clone of lata |
| `LATA_LANGUAGE` | The language of hilo's [sign-in pages](connect-agents.md) and of lata. Default is your Mac's |
| Other `LATA_*` | Passed to lata only. See [what agents can read](#choosing-what-agents-can-read) |
| `HILO_DIR` | Where keys, certificate records, passkeys and the access you granted to agents are stored. Default `~/Library/Application Support/hilo` |

The relay's variables are in `fly.toml`, plus the `HILO_ROUTES` secret. The protocol is in [protocol.md](protocol.md).
