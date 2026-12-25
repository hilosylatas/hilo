# hilo

**hilo** is the "string" in **Hilos y Latas** ("strings and cans"). It makes [lata](https://github.com/hilosylatas/lata), the "can" which runs on your Mac, reachable by AI agents in the cloud.

> **Status: early development.** This version is only the pipe: it carries an encrypted connection from the internet to a test page on your Mac. Sign-in and the connection to lata do not exist yet. See the [issues](https://github.com/hilosylatas/hilo/issues).

## How it works

```mermaid
flowchart LR
    agent["Cloud agent"] -- "TLS" --> relay["<b>relay</b><br/>public server"]
    relay -- "same TLS, unopened" --> front["<b>front end</b><br/>on your Mac"]
    front -. "not built yet" .-> lata["lata"]
```

- The **relay** reads only the hostname at the start of each connection, then copies bytes. It doesn't have the key to decrypt them.
- The **front end** holds that key. Your Mac opens every connection to the relay, so nothing on it listens for inbound connections.

**hilo lacks the keys to read your messages**. The relay still sees IP addresses, hostnames, timing and traffic sizes. Whoever controls the hostname's DNS could obtain another certificate and intercept traffic, though that would appear in public certificate logs. Using your own domain keeps that control with you.

## Configure hosting

Requirements: 

- Node 26 on the Mac
- a hosting domain which supports CAA records
- a host that can forward raw TCP (e.g., a [Fly.io](https://fly.io) account with `flyctl`)

### 1. On the Mac, install and create a relay key:

> [!TIP]
> Replace `mac.example.com` in the following commands with your hostname

   ```sh
   npm ci
   export HILO_HOST=mac.example.com HILO_RELAY=YOUR-APP.fly.dev:8443
   npm run setup
   ```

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

### 6. Open `https://mac.example.com`. The certificate's SHA-256 fingerprint should match the one the Mac printed.

| Variable (Mac) | Purpose |
| --- | --- |
| `HILO_HOST` | The hostname clients use |
| `HILO_RELAY` | The relay's address, with its Mac port |
| `HILO_ACME` | `staging` (default) or `production` |
| `HILO_DIR` | Where keys are stored. Default `~/Library/Application Support/hilo` |

The relay's variables are in `fly.toml`, plus the `HILO_ROUTES` secret. The protocol is in [docs/protocol.md](docs/protocol.md).

## Contributing

The design is still moving, so open an issue before starting anything large. If you're using a coding agent, it should read [AGENTS.md](AGENTS.md).

## License

[MIT](LICENSE)
