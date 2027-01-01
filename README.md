<picture>
  <source media="(prefers-color-scheme: dark)"
          srcset="https://github.com/user-attachments/assets/ab285f4d-267e-44eb-b246-27c750a1e705">
  <img alt="Hilos y Latas: two tin cans joined by a string"
       src="https://github.com/user-attachments/assets/d7683f51-06af-4742-add7-e76fef70e9aa"
       width="480">
</picture>

# hilo

**`hilo`** is the "string" in **Hilos y Latas** ("strings and cans"). It makes [`lata`](https://github.com/hilosylatas/lata), the "can" which runs on your Mac, reachable by AI agents in the cloud.

> **Status: early development.** Claude and other MCP agents can sign in and read new text messages through lata. They can also send messages, if you [allow it](docs/configuration.md#allowing-agents-to-send-messages). See [open issues](https://github.com/hilosylatas/hilo/issues) for the current state of things.

## How it works

```mermaid
flowchart LR
    agent["Cloud agent"] -- "TLS" --> relay["<b>relay</b><br/>public server"]
    relay -- "same TLS, unopened" --> front["<b>front end</b><br/>on your Mac"]
    front -- "private pipe" --> lata["<b>lata</b><br/>reads Messages and Contacts"]
```

- The **relay** reads only the hostname at the start of each connection, then copies bytes. It doesn't have the key to decrypt them.
- The **front end** holds that key, and lets in only the connections you approve with a passkey. Your Mac opens every connection to the relay, so nothing on it listens for inbound connections.
- The front end runs in a [sandbox](docs/privacy-and-security.md#the-sandbox), because strangers can reach it.
- **`lata`** reads your messages and contacts, and decides what agents may see. `hilo` starts it and holds the only connection to it, so other programs on your Mac can't connect.

If you [approve texts from your phone](docs/privacy-and-security.md#approving-texts-from-a-phone), `hilo` carries the encrypted request to your phone and your answer back. It can't read the request or approve it. The page that shows it is hosted separately, by default at https://e.hilosylatas.dev/.

**The relay lacks the keys to read your messages.** They are decrypted only by the front end on your Mac, and by the agents you connect. The relay still sees metadata (IP addresses, hostnames, timing and traffic sizes). Whoever controls the host DNS could obtain another certificate and intercept traffic, though that would appear in public certificate logs, which `hilo` [checks](docs/privacy-and-security.md#checking-for-other-certificates). Using your own domain keeps that control with you.

**`hilo` does not protect you from other programs on your Mac.** Any program running as you could [use Node's folder access](docs/privacy-and-security.md#other-programs-on-your-mac) to read your messages and contacts, and (if you grant permission) to send texts.

## Get started

1. [Setup](docs/setup.md): create the relay, and run `hilo` on your Mac
2. [Connect agents](docs/connect-agents.md): grant (or revoke) access to AI agents
3. [Configuration](docs/configuration.md): available settings

Read [Privacy and security](docs/privacy-and-security.md) for what `hilo` does and does not protect against. The protocol is in [docs/protocol.md](docs/protocol.md).

## Contributing

The design is still moving, so open an issue before starting anything large. If you're using a coding agent, it should read [AGENTS.md](AGENTS.md).

## License

[MIT](LICENSE)
