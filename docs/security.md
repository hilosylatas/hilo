# Security

## What the relay can see

The relay forwards encrypted connections and doesn't have the key to decrypt them. It still sees IP addresses, hostnames, timing and traffic sizes.

Whoever controls the hostname's DNS could obtain another certificate and intercept traffic, though that would appear in public certificate logs. Using your own domain keeps that control with you.

## The sandbox

`npm run mac` starts the front end in a macOS sandbox ([sandbox/front.sb](../sandbox/front.sb)). It can read hilo's code and data folder, Node, and software that Homebrew installed, and connect out on port 443 and the relay's port. It can't read your other files, start programs or listen for connections, whatever access Node has. It reaches lata only through a pipe that hilo gives it.

- A sandbox can't limit connections by hostname. If someone broke into the front end, they could still send out what it can read, including any messages that lata's limits allow.
- It uses `sandbox-exec`, which Apple has deprecated but still ships.

## Other programs on your Mac

**hilo doesn't protect you from other programs on your Mac.** lata needs access to [two folders](https://github.com/hilosylatas/lata/blob/main/docs/setup.md#folder-access), your messages and your contacts, not your whole disk. macOS gives that access to Node, not to lata alone, so any program running as you could use that same Node to read them, even when hilo isn't running. A [signed app](https://github.com/hilosylatas/hilo/issues/14) would fix this.

Such a program could also change hilo's data folder. If you suspect a break-in, `reset` isn't enough: stop hilo, delete the folder (`HILO_DIR`), and set up again with new keys.

## Messages as instructions

Texts are written by other people, and one could try to give your agent instructions. Tell your agent to treat them as data, and limit what else it can do. You can also [limit what it can read](configuration.md#choose-what-agents-can-read).

## If you lose a device

If the device holds a passkey for hilo, run `npm run access -- reset` on the Mac. It ends every connection and forgets every passkey. Then [add a new passkey](setup.md#6-add-a-passkey) and connect your agents again.
