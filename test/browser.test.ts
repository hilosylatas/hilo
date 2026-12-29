import assert from "node:assert/strict";
import { after, before, describe, type TestContext, test } from "node:test";
import { hasChrome, launch } from "./browser.ts";
import {
  CALLBACK,
  newRequest,
  startApp,
  allTranslations as translations,
} from "./sign-in-helpers.ts";

const skip = hasChrome ? false : "Chrome isn't installed. Set CHROME_PATH.";

describe("in Chrome", { skip }, () => {
  let chrome: Awaited<ReturnType<typeof launch>>;
  before(async () => {
    chrome = await launch();
  });
  after(() => chrome.close());

  for (const language of ["en", "es"]) {
    const { pages = {}, oauth = {} } = translations[language] ?? {};

    /** A browser on the page for adding a passkey. */
    const open = async (t: TestContext) => {
      const languages = [language];
      const app = await startApp(t, { languages, translations });
      const path = `/enroll#${app.files.createEnrollCode()}`;
      const page = await chrome.open(app.send, path);
      return { ...app, page };
    };
    /** The same, once it has a passkey, on the approval page. */
    const openApproval = async (t: TestContext) => {
      const app = await open(t);
      await app.page.click("#enroll");
      assert.equal(await app.page.status(), pages.enrolled);
      await app.page.go(`/authorize?${newRequest().query}`);
      await app.page.until(`document.querySelector("#approve")`);
      return app;
    };

    test(`adds a passkey, then approves with it (${language})`, async (t) => {
      const { page, files } = await openApproval(t);
      assert.equal(files.passkeys().length, 1);
      await page.click("#approve");
      await page.until(`location.host === "claude.ai"`);
      assert.equal(page.left.length, 1);
      assert.ok(page.left[0]?.startsWith(`${CALLBACK}?code=`));
      assert.deepEqual(page.problems, []);
    });

    test(`says so if the user cancels, who can try again (${language})`, async (t) => {
      const { page } = await openApproval(t);
      await page.setVerified(false);
      await page.click("#approve");
      assert.equal(await page.status(), pages.cancelled);
      await page.setVerified(true);
      await page.click("#approve");
      await page.until(`location.host === "claude.ai"`);
      assert.deepEqual(page.problems, []);
    });

    test(`shows hilo's own errors (${language})`, async (t) => {
      const { page, clock } = await openApproval(t);
      clock.now += 5 * 60 * 1000;
      await page.click("#approve");
      assert.equal(await page.status(), oauth.expired);
      assert.deepEqual(page.left, []);
      assert.deepEqual(page.problems, []);
    });

    test(`shows a command as code (${language})`, async (t) => {
      const { page } = await open(t);
      await page.go("/style.css");
      await page.until(`location.pathname === "/style.css"`);
      await page.go("/enroll#guess");
      await page.click("#enroll");
      const command = "npm run access -- passkey";
      const expected = oauth.linkExpired?.replace("{{command}}", command);
      assert.equal(await page.status(), expected);
      const code = `document.querySelector("#status code").textContent`;
      assert.equal(await page.evaluate(code), command);
      assert.deepEqual(page.problems, []);
    });

    test(`says so if the browser can't use a passkey (${language})`, async (t) => {
      const { page, files } = await openApproval(t);
      const newCode = () => `#${files.createEnrollCode()}`;
      const refuse = `async () => { throw new DOMException("", "NotSupportedError"); }`;
      for (const [path, button] of [
        [`/authorize?${newRequest().query}`, "#approve"],
        ["/enroll", "#enroll"],
      ] as const) {
        for (const credentials of [
          "undefined",
          `{ get: ${refuse}, create: ${refuse} }`,
        ]) {
          // Leaves the page first, because only the part after # may differ.
          await page.go("/style.css");
          await page.until(`location.pathname === "/style.css"`);
          const code = button === "#enroll" ? newCode() : "";
          await page.go(path + code);
          await page.until(`document.querySelector("${button}")`);
          await page.evaluate(
            `void Object.defineProperty(navigator, "credentials", { value: ${credentials} })`,
          );
          await page.click(button);
          assert.equal(await page.status(), pages.unsupported);
        }
      }
    });

    test(`says so if the connection is lost (${language})`, async (t) => {
      const { page } = await open(t);
      await page.until(`document.readyState === "complete"`);
      page.state.offline = true;
      await page.click("#enroll");
      assert.equal(await page.status(), pages.failed);
      page.state.offline = false;
      await page.click("#enroll");
      await page.until(
        `document.querySelector("#status").textContent === ${JSON.stringify(pages.enrolled)}`,
      );
    });
  }
});
