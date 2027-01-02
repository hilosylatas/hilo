# Setup

Requirements:

- Node 26 on the Mac
- a clone of [lata](https://github.com/hilosylatas/lata) on the Mac, with `npm ci` run in it
- a hosting domain which supports CAA records
- a host that can forward raw TCP (e.g., a [Fly.io](https://fly.io) account with `flyctl`)

## 1. On the Mac, install and create a relay key and a client secret:

> [!TIP]
> Replace `mac.example.com` in the following commands with your hostname

   ```sh
   npm ci
   export HILO_HOST=mac.example.com HILO_RELAY=YOUR-APP.fly.dev:8443
   npm run setup
   ```

   Save the client secret it prints. You need it to [connect Claude](connect-agents.md), and it isn't shown again. `npm run setup -- --new-secret` replaces it.

## 2. Set your app name and region in `fly.toml` and create the relay.

> [!NOTE]
> You will need to pay for a dedicated IPv4 address so Fly can forward traffic without decrypting.

   ```sh
   fly apps create YOUR-APP
   fly ips allocate-v4
   fly secrets set HILO_ROUTES=...   # printed by npm run setup
   fly deploy --ha=false
   ```

## 3. Point `mac.example.com` at the relay address with a DNS `A` record.

## 4. Register with Let's Encrypt and add the CAA records it prints out.

> [!IMPORTANT]
> You should only run this command if you have read and accept the [Let's Encrypt subscriber agreement](https://letsencrypt.org/repository/)

   ```sh
   npm run setup -- --agree-tos
   ```

## 5. Start the Mac side:

   ```sh
   export HILO_LATA=/path/to/lata
   export LATA_ALLOW_CHATS=all   # or a list: see docs/configuration.md
   npm run mac
   ```

   The initial run uses Let's Encrypt's staging service, so web browsers won't trust the certificate. Once you have confirmation that the configuration is correct (i.e., have obtained the certificate), stop the service, set `HILO_ACME=production`, and repeat steps 4 and 5.

## 6. Add a passkey:

   ```sh
   npm run access -- passkey
   ```

   Open the link it prints. It works once, for 10 minutes. Before you continue, check that the certificate's SHA-256 fingerprint in the browser matches the one the Mac printed.

   The passkey is tied to the hostname, so changing `HILO_HOST` later means adding a new one.

## 7. Keep it running:

   A LaunchAgent starts hilo at login, and again if it stops. Stop the copy from step 5 first, because two copies would keep replacing each other.

   1. Copy the example, then replace its placeholder paths, hostname, relay and chats. Keep your copy out of the repo.

      ```sh
      cp launchd/com.hilosylatas.hilo.plist.example ~/Library/LaunchAgents/com.hilosylatas.hilo.plist
      open -e ~/Library/LaunchAgents/com.hilosylatas.hilo.plist
      ```

   2. In System Settings > Privacy & Security > Full Disk Access, add `/opt/homebrew/opt/node@26/bin/node` (press Cmd-Shift-G in the file picker to type the path). **This covers anything that Node runs from launchd, not only lata.** If macOS lets you choose folders ([27.3 does](https://github.com/hilosylatas/lata/blob/main/docs/setup.md#folder-access)), choose only these:

      - `~/Library/Messages`
      - `~/Library/Application Support/AddressBook` (your contacts)
      - your clones of hilo and lata, if they are in a protected place such as Documents

   3. Load it, and check the log for `connected to lata` and `connected to the relay`:

      ```sh
      launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.hilosylatas.hilo.plist
      tail -f ~/Library/Logs/hilo.log
      ```

   To stop it, or before loading an edited copy, run `launchctl bootout gui/$(id -u)/com.hilosylatas.hilo`. Upgrading Node can end its folder access. If the log then says so, remove Node from the list and add it again.

## 8. Check for other certificates:

   ```sh
   npm run certificates
   ```

   `hilo` [looks in the public logs](privacy-and-security.md#checking-for-other-certificates) for certificates that your Mac didn't request, once it has started with `HILO_ACME=production`. Also run this after upgrading from a version that didn't check. It also lists certificates for exactly your hostname from before `hilo` kept a list of its keys. `hilo` doesn't warn about those, because they are probably its own.

## 9. Turn on remote access:

   ```sh
   export HILO_LATA=/path/to/lata
   npm run access -- resume
   ```

   Until then, `lata` refuses every agent that connects through `hilo`. This needs a successful check from the last 12 hours with `HILO_ACME=production`, which `npm run certificates` shows. If it finds a problem, it says what to do. Also run it after changing `HILO_HOST`, or upgrading from a version without this command. To avoid an interruption, update and restart `hilo` first, and run this with the new `lata` before you restart `hilo` again.

Next, [connect an agent](connect-agents.md).
