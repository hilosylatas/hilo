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

## Approving texts from a phone

If you turn on [approval from a phone](https://github.com/hilosylatas/lata/blob/main/docs/design.md#approval-from-a-phone) in lata, the page you open gets the waiting texts through hilo, at `/approval/<id>`. This address needs no sign-in, so anyone can ask it for a batch. What protects the texts:

- They are encrypted, and hilo doesn't have the key. If lata texts you a link, the key is in it, after the `#`, which browsers don't send to any server. If you paired your phone, the key is in the notification, encrypted to the phone.
- The ID can't be guessed. It is a hash of the encrypted batch, so the page also notices if hilo sends anything else.
- hilo can't approve anything. You approve by replying to lata's text, or with a passkey if you [paired your phone](https://github.com/hilosylatas/lata/blob/main/docs/configuration.md#approve-from-your-phone).

The app on a paired phone sends your answer to the same address, and hilo passes it to lata. lata checks it:

- **Approving** takes your passkey, whose signature covers that exact batch.
- **Cancelling** doesn't take your passkey, only a proof made with the batch's key, which hilo doesn't have.
- **Pairing** goes through here too, encrypted with a secret from the QR code on your Mac.

So someone who broke into hilo couldn't approve or cancel anything, or pair their own phone. Nor could they make the app say "Approved", "Cancelled" or "Paired" when it isn't so, because lata signs those results with a key that hilo doesn't have.

While the approved texts go out, the app asks lata how it goes, the same way. lata signs that too. It holds only how many were sent, failed, are unclear or are still waiting, and whether sending is paused, without names, numbers or texts.

They could still lose or delay your answer, hide how sending went, or say falsely that it failed or that nothing is waiting. "Approved" confirms only your approval, not that the texts went out. Unless the app goes on to say "Sent", or says "Cancelled", check on your Mac with lata's `npm run outbox -- list`.

Someone could still send so many requests that, for a while, the page can't load, your answer can't get through, or the app can't show how sending goes. If that happens, use your Mac instead: lata's `npm run outbox` command approves what is waiting, and `npm run outbox -- list` shows what is still being sent.

## Messages as instructions

Texts are written by other people, and one could try to give your agent instructions. Tell your agent to treat them as data, and limit what else it can do. You can also [limit what it can read](configuration.md#choose-what-agents-can-read).

## If you lose a device

If you paired the device to approve texts, run `npm run phone -- remove` in the lata folder on the Mac. Resetting hilo doesn't do this, so the device could still approve texts.

If the device holds a passkey for hilo, run `npm run access -- reset` in the hilo folder. It ends every connection and forgets every passkey. Then [add a new passkey](setup.md#6-add-a-passkey) and connect your agents again.
