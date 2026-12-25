# hilo

**hilo** is the "string" in **Hilos y Latas** ("strings and cans"). It makes [lata](https://github.com/hilosylatas/lata), the "can" which runs on your Mac, reachable by AI agents in the cloud.

> **Status: early development.** Claude and other MCP agents can sign in and call an `echo` tool on your Mac. The connection to lata does not exist yet, so no messages are involved. See the [issues](https://github.com/hilosylatas/hilo/issues).

## How it works

```mermaid
flowchart LR
    agent["Cloud agent"] -- "TLS" --> relay["<b>relay</b><br/>public server"]
    relay -- "same TLS, unopened" --> front["<b>front end</b><br/>on your Mac"]
    front -. "not built yet" .-> lata["lata"]
```

- The **relay** reads only the hostname at the start of each connection, then copies bytes. It doesn't have the key to decrypt them.
- The **front end** holds that key, and lets in only the connections you approve with a passkey. Your Mac opens every connection to the relay, so nothing on it listens for inbound connections.
- The front end runs in a [sandbox](#the-sandbox), because strangers can reach it.

**hilo lacks the keys to read your messages**. The relay still sees IP addresses, hostnames, timing and traffic sizes. Whoever controls the hostname's DNS could obtain another certificate and intercept traffic, though that would appear in public certificate logs. Using your own domain keeps that control with you.

## Configure hosting

Requirements: 

- Node 26 on the Mac
- a hosting domain which supports CAA records
- a host that can forward raw TCP (e.g., a [Fly.io](https://fly.io) account with `flyctl`)

### 1. On the Mac, install and create a relay key and a client secret:

> [!TIP]
> Replace `mac.example.com` in the following commands with your hostname

   ```sh
   npm ci
   export HILO_HOST=mac.example.com HILO_RELAY=YOUR-APP.fly.dev:8443
   npm run setup
   ```

   Save the client secret it prints. You need it to connect Claude, and it isn't shown again. `npm run setup -- --new-secret` replaces it.

### 2. Set your app name and region in `fly.toml` and create the relay.

> [!NOTE]
> You will need to pay for a dedicated IPv4 address so Fly can forward traffic without decriptying. 

   ```sh
   fly apps create YOUR-APP
   fly ips allocate-v4
   fly secrets set HILO_ROUTES=...   # printed by npm run setup
   fly deploy --ha=false
   ```

### 3. Point `mac.example.com` at the relay address with a DNS `A` record.

### 4. Register with Let's Encrypt and add the CAA records it prints out.

> [!IMPORTANT]
> You should only run this command if you have read and accept the [Let's Encrypt subscriber agreement](https://letsencrypt.org/repository/)

   ```sh
   npm run setup -- --agree-tos
   ```

### 5. Start the Mac side:

   ```sh
   npm run mac
   ```

   The initial run uses Let's Encrypt's staging service, so web browsers won't trust the certificate. Once you have confirmation that the configuration is correct (i.e., have obtained the certificate), stop the service, set `HILO_ACME=production`, and repeat steps 4 and 5.

### 6. Add a passkey:

   ```sh
   npm run access -- passkey
   ```

   Open the link it prints. It works once, for 10 minutes. Before you continue, check that the certificate's SHA-256 fingerprint in the browser matches the one the Mac printed.

   The passkey is tied to the hostname, so changing `HILO_HOST` later means adding a new one.
## Connect Claude

In Claude's connector settings, add a custom connector and choose to use your own OAuth client:

| Field | Value |
| --- | --- |
| URL | `https://mac.example.com/mcp` |
| Client ID | `claude` |
| Client secret | The one that setup printed |

Claude then opens hilo's approval page. **Approve only a connection you started yourself.**

To see or end access, run these on the Mac. They take effect at once.

```sh
npm run access -- list
npm run access -- revoke   # ends every connection
npm run access -- reset    # also forgets every passkey, for example after losing a device
```

### Other agents

Any agent that supports MCP over HTTP should work if it lets you enter a client ID and secret. So far, hilo has been tested only with Claude. Agents that can only register themselves aren't supported.

Find the agent's callback address (also called a redirect URI) in its documentation. Then give the agent a name, which the approval page will show:

```sh
npm run access -- add-agent "My agent" https://agent.example/callback
```

Enter the URL, client ID and secret it prints into the agent. Each agent has its own secret, so you can remove one without affecting the others:

```sh
npm run access -- list                    # shows each agent's client ID
npm run access -- remove-agent CLIENT_ID
```

### Claude Code, for development

Claude Code connects without a secret, so this is off by default. Turn it on only while you need it, by starting the Mac side with `HILO_CLAUDE_CODE=on`. Then run this and sign in with `/mcp`:

```sh
claude mcp add --transport http --client-id claude-code hilo https://mac.example.com/mcp
```

Starting hilo without the setting ends Claude Code's access.

## The sandbox

`npm run mac` starts the front end in a macOS sandbox ([sandbox/front.sb](sandbox/front.sb)). It can read hilo's code and data folder, Node, and software that Homebrew installed, and connect out on port 443 and the relay's port. It can't read your other files, start programs or listen for connections, even if Node has Full Disk Access.

- A sandbox can't limit connections by hostname. If someone broke into the front end, they could still send out what it can read.
- They could also change that data folder. If you suspect a break-in, `reset` isn't enough: stop hilo, delete the folder (`HILO_DIR`), and set up again with new keys.
- It uses `sandbox-exec`, which Apple has deprecated but still ships.

## Settings

| Variable (Mac) | Purpose |
| --- | --- |
| `HILO_HOST` | The hostname clients use |
| `HILO_RELAY` | The relay's address, with its Mac port |
| `HILO_ACME` | `staging` (default) or `production` |
| `HILO_CLAUDE_CODE` | `on` lets Claude Code ask for access. Default `off` |
| `HILO_DIR` | Where keys, passkeys and approved connections are stored. Default `~/Library/Application Support/hilo` |

The relay's variables are in `fly.toml`, plus the `HILO_ROUTES` secret. The protocol is in [docs/protocol.md](docs/protocol.md).

## Contributing

The design is still moving, so open an issue before starting anything large. If you're using a coding agent, it should read [AGENTS.md](AGENTS.md).

## License

[MIT](LICENSE)
