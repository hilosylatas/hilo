# Relay protocol, version 1

How a Mac connects to a hilo relay. The relay forwards encrypted connections by hostname. It never holds the TLS key, so it can't read what it carries.

```mermaid
sequenceDiagram
    participant C as Client
    participant R as Relay
    participant M as Mac
    M->>R: control connection: hello (hostname, key)
    R->>M: ready
    C->>R: TLS ClientHello (hostname in SNI)
    R->>M: open (one-time ID, client IP)
    M->>R: new connection: stream (ID)
    R->>M: the client's bytes, unchanged
    Note over C,M: TLS handshake and traffic, end to end
```

## Two ports

- **Public port** (443): clients connect here with ordinary TLS.
- **Mac port** (8443): the Mac opens every connection here, over TLS. This outer TLS protects the key and IDs below. It is separate from the client's TLS, which passes through it unopened.

## Messages

Each message is one line of JSON ending in `\n`, at most 4096 bytes. Receivers ignore unknown fields and close the connection on a message they don't understand.

The first line on a Mac connection decides what it is.

### Control connection

One per hostname. A newer one replaces the older one, so a Mac can reconnect before the relay notices that the old connection died.

| Direction | Message | Meaning |
| --- | --- | --- |
| Mac to relay | `{"type":"hello","v":1,"host":"...","key":"..."}` | Claims the hostname |
| Relay to Mac | `{"type":"ready"}` | Accepted |
| Relay to Mac | `{"type":"error","code":"..."}` | Refused, then closed. Codes: `unauthorized`, `unsupported_version`, `replaced` |
| Relay to Mac | `{"type":"open","id":"...","ip":"..."}` | A client is waiting |
| Relay to Mac | `{"type":"ping"}` | Sent every 20 seconds |
| Mac to relay | `{"type":"pong"}` | Answers a ping |

Either side closes the connection after 60 seconds without a message.

The key is 32 random bytes, base64url encoded. The relay stores only its SHA-256 hash. An unknown hostname and a wrong key both give `unauthorized`.

### Stream connection

One per client connection. The Mac sends `{"type":"stream","v":1,"id":"..."}`. Everything after that line, in both directions, is the client's connection, byte for byte. The relay sends no reply line.

IDs are random, work once, and expire after 10 seconds. If the ID isn't valid, or the version is unsupported, the relay closes the connection.

## Client connections

The relay reads the first TLS message to find the hostname, then forwards that message along with everything after it. It closes the connection without a reply if the message is malformed, has no hostname, is over 16 KB or takes over 5 seconds, or if no Mac is connected for that hostname. The first line on a Mac connection has the same 5 seconds. They count from when the connection opened, including any PROXY header.

The relay also limits open connections per IP, per hostname and in total. It closes any over a limit without a reply.

## What the relay can see

Hostnames, IP addresses, timing and byte counts. Its logs contain nothing else.

A relay operator who also controls the hostname's DNS could obtain another certificate and intercept traffic. That is an active attack, visible in public certificate logs, which the Mac side [checks](privacy-and-security.md#checking-for-other-certificates). This protocol doesn't prevent it.
