# Configuration

## Choose what agents can read

lata enforces these limits itself, so breaking into the front end doesn't lift them. Set them in the LaunchAgent. lata's [Configuration](https://github.com/hilosylatas/lata/blob/main/docs/configuration.md) and [Privacy and security](https://github.com/hilosylatas/lata/blob/main/docs/security.md#remote-access) docs describe them in full.

- **Chats:** `LATA_ALLOW_CHATS` is required: a list, or `all`. `LATA_DENY_CHATS` hides chats.
- **Unknown senders** are always withheld. Agents see that they wrote, but not what.
- **History:** the last 7 days (`LATA_REMOTE_HISTORY_DAYS`).
- **Calls:** 120 an hour (`LATA_REMOTE_CALLS_PER_HOUR`).
- Agents can't change filters or allowed senders.
- Agents can't send texts through hilo, even with `LATA_SEND=on`. That setting is only for agents on the Mac.

## Settings

| Variable (Mac) | Purpose |
| --- | --- |
| `HILO_HOST` | The hostname clients use |
| `HILO_RELAY` | The relay's address, with its Mac port |
| `HILO_ACME` | `staging` (default) or `production` |
| `HILO_CLAUDE_CODE` | `on` lets Claude Code ask for access. Default `off` |
| `HILO_LATA` | Your clone of lata |
| `LATA_*` | Passed to lata only. See [what agents can read](#choose-what-agents-can-read) |
| `HILO_DIR` | Where keys, passkeys and approved connections are stored. Default `~/Library/Application Support/hilo` |

The relay's variables are in `fly.toml`, plus the `HILO_ROUTES` secret. The protocol is in [protocol.md](protocol.md).
