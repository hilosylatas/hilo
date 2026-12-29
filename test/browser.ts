import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { ORIGIN, type Send } from "./sign-in-helpers.ts";

// Runs the sign-in pages in Chrome, at their real address and under their real
// policy. The test's own app answers every request, and nothing reaches the
// network.

const chromePath =
  process.env.CHROME_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
export const hasChrome = existsSync(chromePath);

// biome-ignore lint/suspicious/noExplicitAny: Chrome's messages have no types here.
type Message = any;

export async function launch() {
  const profile = await mkdtemp(join(tmpdir(), "hilo-chrome-"));
  const chrome = spawn(
    chromePath,
    [
      "--headless=new",
      // A pipe, so that no other program can connect.
      "--remote-debugging-pipe",
      `--user-data-dir=${profile}`,
      "--host-resolver-rules=MAP * ~NOTFOUND",
      "--disable-background-networking",
      "--lang=en-US",
      "--no-first-run",
      "--no-default-browser-check",
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] },
  );
  const closed = new Promise<void>((resolve) => {
    chrome.on("close", () => resolve());
  });
  const input = chrome.stdio[3] as Writable;
  const output = chrome.stdio[4] as Readable;
  input.on("error", () => {});

  const waiting = new Map<number, PromiseWithResolvers<Message>>();
  const listeners = new Map<string, (message: Message) => void>();
  let lastId = 0;
  const call = (method: string, params: object = {}, sessionId?: string) => {
    const id = ++lastId;
    const answer = Promise.withResolvers<Message>();
    waiting.set(id, answer);
    input.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
    return answer.promise;
  };
  let received = "";
  output.setEncoding("utf8").on("data", (data: string) => {
    const messages = (received + data).split("\0");
    received = messages.pop() ?? "";
    for (const message of messages.map((each) => JSON.parse(each))) {
      const answer = waiting.get(message.id);
      waiting.delete(message.id);
      if (message.error) answer?.reject(new Error(message.error.message));
      else if (answer) answer.resolve(message.result);
      else listeners.get(message.sessionId)?.(message);
    }
  });
  closed.then(() => {
    for (const { reject } of waiting.values()) reject(new Error("Closed"));
  });

  /** Opens a page in a new browser, whose user has a passkey device. */
  const open = async (app: Send, path: string) => {
    const { browserContextId } = await call("Target.createBrowserContext");
    const { targetId } = await call("Target.createTarget", {
      url: "about:blank",
      browserContextId,
    });
    const { sessionId } = await call("Target.attachToTarget", {
      targetId,
      flatten: true,
    });
    const send = (method: string, params?: object) =>
      call(method, params, sessionId);
    /** Anything here is a bug in the page. */
    const problems: string[] = [];
    /** Where the page sent the browser, outside hilo. */
    const left: string[] = [];
    const state = { offline: false };

    const answer = async ({ requestId, request }: Message) => {
      const respond = (
        responseCode: number,
        headers: Record<string, string | string[] | undefined>,
        body: string,
      ) =>
        send("Fetch.fulfillRequest", {
          requestId,
          responseCode,
          responseHeaders: Object.entries(headers).map(([name, value]) => ({
            name,
            value: String(value),
          })),
          body: Buffer.from(body).toString("base64"),
        });
      const url = new URL(request.url);
      // Chrome asks for this by itself, on any site.
      if (url.pathname === "/favicon.ico") return respond(404, {}, "");
      if (url.origin !== ORIGIN) {
        left.push(url.href);
        return respond(200, { "content-type": "text/plain" }, "");
      }
      if (state.offline) {
        const errorReason = "ConnectionFailed";
        return send("Fetch.failRequest", { requestId, errorReason });
      }
      const { status, headers, text } = await app(url.pathname + url.search, {
        method: request.method,
        headers: lower(request.headers),
        body: request.postData,
      });
      return respond(status, headers, text);
    };

    listeners.set(sessionId, ({ method, params }) => {
      if (method === "Fetch.requestPaused") {
        // Fails if the page has moved on, which is fine.
        answer(params).catch(() => {});
      } else if (method === "Runtime.exceptionThrown") {
        problems.push(JSON.stringify(params.exceptionDetails));
      } else if (
        method === "Log.entryAdded" &&
        params.entry.source !== "network"
      ) {
        problems.push(params.entry.text);
      }
    });

    await send("Page.enable");
    await send("Runtime.enable");
    await send("Log.enable");
    await send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
    await send("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await send("WebAuthn.enable");
    const { authenticatorId } = await send("WebAuthn.addVirtualAuthenticator", {
      options: {
        protocol: "ctap2",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
    const go = (to: string) => send("Page.navigate", { url: ORIGIN + to });
    await go(path);

    const evaluate = async (expression: string): Promise<Message> => {
      const { result, exceptionDetails } = await send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
        // Chrome allows some things only after a click.
        userGesture: true,
      });
      if (exceptionDetails) {
        throw new Error(exceptionDetails.exception?.description);
      }
      return result.value;
    };
    const until = async (expression: string) => {
      const deadline = Date.now() + 10_000;
      while (!(await evaluate(expression).catch(() => false))) {
        if (Date.now() > deadline) throw new Error(`Never: ${expression}`);
        await sleep(20);
      }
    };
    return {
      problems,
      left,
      state,
      go,
      evaluate,
      until,
      click: async (selector: string) => {
        const button = `document.querySelector(${JSON.stringify(selector)})`;
        await until(`document.readyState === "complete" && ${button}`);
        await evaluate(`${button}.click()`);
      },
      /** Waits until the page says something, and returns it. */
      status: async (): Promise<string> => {
        const text = `document.querySelector("#status").textContent`;
        await until(text);
        return evaluate(text);
      },
      /** Whether the user agrees when the device asks. */
      setVerified: (isUserVerified: boolean) =>
        send("WebAuthn.setUserVerified", { authenticatorId, isUserVerified }),
      screenshot: async (): Promise<Buffer> => {
        const { data } = await send("Page.captureScreenshot");
        return Buffer.from(data, "base64");
      },
    };
  };

  return {
    open,
    close: async () => {
      call("Browser.close").catch(() => {});
      const timer = setTimeout(() => chrome.kill("SIGKILL"), 5_000);
      await closed;
      clearTimeout(timer);
      await rm(profile, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}

const lower = (headers: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]),
  );
