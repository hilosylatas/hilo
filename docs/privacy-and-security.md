# Privacy and security

## What the relay can see

The relay forwards encrypted connections and lacks the key to decrypt them. It still sees some metadata (IP addresses, hostnames, timing and traffic sizes).

The owner of the host DNS could obtain another certificate and intercept traffic. Using your own domain keeps that control with you, and `hilo` [checks the public certificate logs](#checking-for-other-certificates) for such a certificate.

## Checking for other certificates

Certificate authorities publish the certificates they issue in public logs. `hilo` keeps a list of the keys that it requested certificates with. Every 6 hours, it searches the logs for certificates that work for your hostname, and compares their keys with that list. It writes any other to its log, and `lata` shows a warning on the Mac, with a button that pauses agents' access. While such a certificate is valid, the warning returns once a day until you accept the certificate. If `hilo` restarts before you answer the warning, it appears again. To see what `hilo` found, run this in the `hilo` folder, [with its settings](connect-agents.md):

```sh
npm run certificates
```

The check has limits:

- It doesn't warn about a certificate for exactly your hostname from before `hilo` kept a list of its keys, because that is probably its own. `npm run certificates` lists those separately, so check that you recognize their dates and issuer
- It warns you after a certificate is issued. It doesn't prevent one, and it can take a while for one to appear in the logs. [CAA records](setup.md) limit who can get one, but not for someone who controls your DNS
- It finds only certificates that haven't expired. Some last only a day, and can take hours to appear in the logs. If `hilo` can't check for more than 12 hours, for example because the Mac is off, one could come and go unseen. `npm run certificates` shows such gaps, and says so if the last check was over 12 hours ago. `npm run access -- resume` mentions the latest gap
- Someone who broke into the front end could hide a certificate. They could already read the decrypted traffic
- It checks only with `HILO_ACME=production`, because browsers and agents don't trust staging certificates

`hilo` searches with [SSLMate's Certificate Search API](https://sslmate.com/ct_search_api/), which therefore sees your hostname and your Mac's IP address. The hostname is already in the public logs. You can [use your own API key](configuration.md#searching-the-certificate-logs).

### If you find a certificate you don't recognize

It could be harmless. Your DNS provider may have issued one (for example, with Cloudflare's Universal SSL), or you may have requested one yourself, such as by running `hilo` on another Mac. If you recognize it, run `npm run certificates -- accept` with its key hash.

Otherwise, assume that someone can intercept the connections to your Mac:

1. Pause access, if you haven't yet: click **Pause access** in the warning, or run `npm run remote -- pause` in the `lata` folder. This also cancels what agents asked to send through `hilo`
2. Secure your accounts with your DNS provider and domain registrar, and check the DNS records, including the CAA records
3. Ask the certificate's issuer to revoke it
4. Once your DNS is secure, run `npm run access -- resume` in the `hilo` folder. It makes sure that access is paused, ends the access of every agent and forgets all passkeys, because someone could have stolen them, and then turns access on again
5. Replace the client secrets, because agents send them over the same connection: Claude's with `npm run setup -- --new-secret`, and other agents' by [removing and adding them](connect-agents.md)
6. [Add a passkey](setup.md#6-add-a-passkey) and connect your agents again

Don't accept the certificate. `npm run certificates` goes on listing it as a threat until it expires, even if it was revoked, because not every program checks for that. After it expires:

- If your DNS was secure before you connected your agents again, run `npm run certificates -- dismiss` with its key hash
- If you aren't sure, someone may have intercepted the new access too. Repeat steps 4 to 6. Resetting access then also clears the expired certificate

## The sandbox

`npm run mac` starts the front end in a macOS sandbox ([sandbox/front.sb](../sandbox/front.sb)) via `sandbox-exec`. It can read `hilo`'s code and data folder, Node, and dependencies installed by Homebrew. It can connect out on port 443 and the relay port. It cannot read your other files, start programs, or listen for connections, regardless of other access granted to Node. Communication reaches `lata` only through a pipe that `hilo` gives it.

> [!IMPORTANT]
> The sandbox cannot limit connections by hostname. If someone were to break into the front end, they could still send out what is accessible through the sandbox, including any messages allowed by `lata`'s limits.

## Other programs on your Mac

**`hilo` doesn't protect you from other programs on your Mac.** `lata` needs access to [two folders](https://github.com/hilosylatas/lata/blob/main/docs/setup.md#folder-access), your messages, and your contacts. macOS grants that access to `lata` through Node, so any program running as you could use that same Node executable to read them, even when `hilo` isn't running. If you allow agents to send messages, macOS grants control of Messages to Node, so such a program could use Node to send texts without `lata`'s limits. Node's permissions remain after you disable the flag in `lata` unless you also turn off the Node permission in System Settings > Privacy & Security > Automation. A [signed app](https://github.com/hilosylatas/hilo/issues/14) (future enhancement) would fix this.

A rogue program on your computer could also change `hilo`'s data folder. If you suspect a break-in, `npm run access -- reset` isn't enough:

1. Stop `hilo` (e.g., `launchctl bootout gui/$(id -u)/com.hilosylatas.hilo`)
2. In the `lata` folder, run `npm run outbox -- stop` to cancel pending messages, and `npm run remote -- pause`. Otherwise remote access would still be on once you set up `hilo` again, without a check for other certificates
3. Check recipient (`npm run recipients -- list`) and sender (`npm run senders -- list`) lists and remove anyone you did not add
4. Restart your MCP clients
5. Run `npm run phone -- remove`, even if you never connected a phone
6. Delete `hilo`'s LaunchAgent, and [create it again from the example](setup.md).
7. Look for certificates before you delete the records of them in the next step, because `hilo` can't tell afterwards which ones it requested:
   - Run `npm run certificates`, and ask the issuers to revoke any that you don't recognize
   - [Revoke](https://letsencrypt.org/docs/revoking/) `hilo`'s own certificates too, because the program could have copied their keys. `npm run certificates` doesn't list those. [SSLMate](https://sslmate.com/ct_search_api/) shows every certificate for your hostname
8. Delete `hilo`'s folder (`HILO_DIR`), and set up again with new keys. If you had [saved an SSLMate API key](configuration.md#searching-the-certificate-logs), revoke it in your SSLMate account, because deleting the folder doesn't, and save a new one
9. Then connect your phone again and restore other settings

## Sending texts

Agents cannot send through `hilo` unless you [turn it on](configuration.md#allowing-agents-to-send-messages). `lata` decides whether a message requires your approval, so breaking into the front end does not remove its control. However, an attacker in the sandbox can invoke `lata`. Without your approval, they could:

- text anyone on your allowed recipients list
- reply once to each person you know who wrote recently and hasn't been answered

Both count toward the hourly limit (`LATA_SEND_PER_HOUR`), and those messages could contain anything that agents can read. They could also:

- see, cancel or replace what agents asked to send through hilo
- block traffic 

An attacker in the sandbox cannot approve anything, or see or cancel what agents on the Mac are doing.

Prompt injection through a text message could do some of these things, as well. See [tricking an agent](#messages-as-instructions).

Revoking an agent's access does not cancel texts it already asked to send. Run `npm run outbox -- stop` in the `lata` folder to cancel everything not sent yet.

## Approving texts from a phone

If you turn on [approval from a phone](https://github.com/hilosylatas/lata/blob/main/docs/design.md#approval-from-a-phone) in `lata`, the page you open gets the waiting texts through `hilo`, at `/approval/<id>`. The webpage does not require an account, but instead offers the following protection:

- Every approval is encrypted and the viewer must provide the key. When `lata` sends you a push notification the key is in the notification, which itself is protected by Apple's encryption
- Every approval has a unique identifier which is resistant to guessing. This identifier is a hash of the encrypted request, so the page can detect tampering
- Each approval requires authentication using a passkey from a [connected phone](https://github.com/hilosylatas/lata/blob/main/docs/configuration.md#approve-from-your-phone) with a signature that covers only the specific approval

Cancelling does not require the passkey, though it does require the encryption key.

Disconnecting the phone in the app also goes through `hilo` without the passkey. It requires a key that `lata` sends the phone in an encrypted notification, and that can do nothing else. `lata` signs its confirmation, but someone who broke into `hilo` could drop the request and say falsely that the phone was already disconnected. The app then forgets the connection, while `lata` still trusts the phone and sends it requests that never arrive. The app tells you when it has no signed confirmation. To check, run `npm run phone -- status` in the `lata` folder, and `npm run phone -- remove` if it says that a phone is connected and you haven't connected another one since.

Someone who broke into `hilo`, or flooded it with requests, could still lose or delay your answer, hide how sending went, or say falsely that it failed or that nothing is waiting. "Approved" confirms only your approval, not that the messages went out. If in doubt, check on your Mac: in the `lata` folder, `npm run outbox -- list` shows what is waiting or still being sent, and `npm run outbox` can also approve or cancel it.

## Messages as instructions

Texts are written by other people, and someone could use them to try to give your agent instructions. Tell your agent to treat them as untrusted data, and limit what else it can do with them. You can also [limit what it can read](configuration.md#choosing-what-agents-can-read).

Allowing agents to send on your behalf exposes more risk. Someone you know -- or someone using their phone -- could write a text to you in hopes of having an agent reply without your approval. `lata` limits who can receive replies and how often, but not the content of those replies. Only allow agents to read chats that you could stand to see leaked.

## If you lose a device

This applies to any device that approves texts or holds a passkey for `hilo`, including a passkey that syncs to it.

1. If you connected it to approve texts, run `npm run phone -- remove` in the `lata` folder. Resetting `hilo` doesn't do this
2. Run `npm run access -- reset` in the `hilo` folder, [with its settings](connect-agents.md)
3. If you allowed sending, also run `npm run outbox -- stop` in the `lata` folder
4. Remove the device from your Apple Account
5. [Add a new passkey](setup.md#6-add-a-passkey) and connect your agents again.
