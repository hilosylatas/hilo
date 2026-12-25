import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";

const root = dirname(dirname(import.meta.dirname));

/**
 * Where Homebrew keeps Node's libraries: /opt/homebrew, or /usr/local on Intel
 * Macs. Without Homebrew, Node's own folder has all it needs.
 */
export function librariesFolder(node: string): string {
  const [homebrew, rest] = node.split("/Cellar/");
  return homebrew && rest ? homebrew : dirname(dirname(node));
}

/** The command that runs Node in the sandbox described by front.sb. dir must be a real path. */
export function sandboxed(
  { dir, relayPort }: { dir: string; relayPort: number },
  nodeArguments: string[],
): [command: string, args: string[]] {
  const node = realpathSync(process.execPath);
  const parameters = {
    NODE: node,
    NODE_DIR: dirname(dirname(node)),
    LIBRARIES: librariesFolder(node),
    ROOT: realpathSync(root),
    DATA: dir,
    RELAY: `*:${relayPort}`,
  };
  return [
    "/usr/bin/sandbox-exec",
    [
      ...Object.entries(parameters).flatMap(([name, value]) => [
        "-D",
        `${name}=${value}`,
      ]),
      "-f",
      join(root, "sandbox", "front.sb"),
      node,
      ...nodeArguments,
    ],
  ];
}
