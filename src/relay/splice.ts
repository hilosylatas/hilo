import type { Socket } from "node:net";

/**
 * Copies bytes both ways until both sides finish. Pipes slow the sender down
 * when the receiver is slow, so memory use stays small.
 */
export function splice(
  a: Socket,
  b: Socket,
  idleMs: number,
  done: () => void,
): void {
  let open = 2;
  for (const [from, to] of [
    [a, b],
    [b, a],
  ] as const) {
    from.setTimeout(idleMs, () => from.destroy());
    from.on("error", () => {});
    from.once("close", () => {
      // After a clean end, let the other side finish sending what it has.
      if (from.readableEnded) to.destroySoon();
      else to.destroy();
      open -= 1;
      if (open === 0) done();
    });
    from.pipe(to);
  }
  // Either side may have closed before the listeners above were added.
  if (a.destroyed || b.destroyed) {
    a.destroy();
    b.destroy();
  }
}
