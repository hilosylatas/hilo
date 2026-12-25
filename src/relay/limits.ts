import { isIPv6 } from "node:net";

/** Counts open connections per key, up to a maximum. */
export class ConnectionLimit {
  readonly #max: number;
  readonly #open = new Map<string, number>();

  constructor(max: number) {
    this.#max = max;
  }

  /** Returns a function that gives the place back, or null when full. */
  enter(key: string): (() => void) | null {
    const count = this.#open.get(key) ?? 0;
    if (count >= this.#max) return null;
    this.#open.set(key, count + 1);
    let left = false;
    return () => {
      if (left) return;
      left = true;
      const now = (this.#open.get(key) ?? 1) - 1;
      if (now > 0) this.#open.set(key, now);
      else this.#open.delete(key);
    };
  }
}

/** One IPv6 network usually has a whole /64, so count those together. */
export function ipKey(ip: string): string {
  if (ip.toLowerCase().startsWith("::ffff:") && ip.includes(".")) {
    return ip.slice(7);
  }
  if (!isIPv6(ip)) return ip;
  const [head = "", tail] = ip.split("::");
  const groups = head === "" ? [] : head.split(":");
  if (tail !== undefined) {
    const after = tail === "" ? 0 : tail.split(":").length;
    while (groups.length + after < 8) groups.push("0");
    groups.push(...tail.split(":"));
  }
  return groups
    .slice(0, 4)
    .map((group) => Number.parseInt(group || "0", 16).toString(16))
    .join(":");
}
