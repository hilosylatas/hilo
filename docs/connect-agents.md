# Connect agents

Finish [setup](setup.md) first. To limit what agents see, read [Configuration](configuration.md).

Run the `npm run access` commands below in the `hilo` folder on your Mac. They need the same `HILO_HOST` and `HILO_RELAY` as [setup](setup.md), and don't read them from the LaunchAgent, so set them first in each new terminal:

```sh
export HILO_HOST=mac.example.com HILO_RELAY=YOUR-APP.fly.dev:8443
```

If you set `HILO_DIR`, export that too. `npm run access -- resume` also needs `HILO_LATA`, and the same `LATA_CHAT_DB` as `hilo`, if you set that.

hilo's sign-in pages use the same language as lata: `LATA_LANGUAGE` in `hilo`'s LaunchAgent, or else your Mac's language. They are in English, Spanish, French and Simplified Chinese, and use English for any other language.

## Claude

In Claude's connector settings, add a custom connector and choose to use your own OAuth client:

| Field | Value |
| --- | --- |
| URL | `https://mac.example.com/mcp` |
| Client ID | `claude` |
| Client secret | The one that setup printed |

Claude then opens hilo's approval page. **Approve only a connection you started yourself.**

Claude keeps its own copy of the tools' descriptions. After updating lata, or turning [sending](configuration.md#allowing-agents-to-send-messages) on or off, open the connector's ••• menu and choose **Refresh Tools List**.

## Other agents

Any agent that supports MCP over HTTP should work if it lets you enter a client ID and secret. Agents that can only register themselves aren't supported.

Find the agent's callback address (also called a redirect URI) in its documentation. Then give the agent a name, which the approval page will show:

```sh
npm run access -- add-agent "My agent" https://agent.example/callback
```

Enter the URL, client ID and secret it prints into the agent. Each agent has its own secret, so you can remove one without affecting the others:

```sh
npm run access -- list                    # shows each agent's client ID
npm run access -- remove-agent CLIENT_ID
```

## Claude Code, for development

Claude Code connects without a secret, so this is off by default. Turn it on only while you need it, by starting the Mac side with `HILO_CLAUDE_CODE=on`. Then run this and sign in with `/mcp`:

```sh
claude mcp add --transport http --client-id claude-code hilo https://mac.example.com/mcp
```

Starting hilo without the setting revokes Claude Code's access.

## View or revoke access

Run these on the Mac. They take effect at once.

```sh
npm run access -- list
npm run access -- revoke   # revokes every agent's access
npm run access -- reset    # also forgets every passkey, for example after losing a device
```

To stop agents for a while without ending their access, run `npm run remote -- pause` in the `lata` folder. It also cancels what they asked to send. To let them go on, run `npm run access -- resume` in the `hilo` folder. It first [looks for certificates](privacy-and-security.md#checking-for-other-certificates) that someone could have used to intercept the connection. If there are any that you haven't accepted, it asks you to reset access, and pauses it first if you haven't. It turns access on only for the hostname in `HILO_HOST`.

If [agents can send](configuration.md#allowing-agents-to-send-messages), changing access doesn't cancel messages already queued to send. To cancel pending messages, run `npm run outbox -- stop` in the `lata` folder.

## Instruct your agent

Texts are written by other people, so tell your agent to treat them as data, and limit what else it can do.

An agent that polls on a schedule must save `next_cursor` after each run and pass the last received value on the next call.

If agents can send, give instructions on what they may answer by themselves. Sending messages is an asynchronous operation and may require approval or be delayed. To see whether the message was actually delivered the agent can check with `get_send_status`.
