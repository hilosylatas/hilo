import { readFileSync } from "node:fs";
import type { Key, Texts } from "./i18n.ts";
import { PASSKEY_COMMAND } from "./oauth.ts";

const asset = (name: string) =>
  readFileSync(new URL(`./assets/${name}`, import.meta.url), "utf8");

export const script = asset("sign-in.js");
export const style = asset("style.css");

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);

/**
 * Everything on a page comes from hilo itself, and nothing can frame it. There
 * is no cross-origin-opener-policy, because it would break agents that sign in
 * with a popup.
 */
export const pageHeaders = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-frame-options": "DENY",
};

/** Escapes every part exactly once. Values are in bold, or in this element. */
const sentence = (
  texts: Texts,
  key: Key,
  values?: Record<string, string>,
  element = "strong",
) =>
  texts
    .sentence(key, values)
    .map(({ text, value }) =>
      value ? `<${element}>${escapeHtml(text)}</${element}>` : escapeHtml(text),
    )
    .join("");

const page = (
  { language }: Texts,
  title: string,
  body: string,
) => `<!doctype html>
<html lang="${language}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="/style.css">
<script src="/sign-in.js" type="module"></script>
</head>
<body>
<main>
<h1>${escapeHtml(title)}</h1>
${body}
<p id="status" role="status"></p>
</main>
</body>
</html>
`;

/** With what the script says afterwards, because it has no texts of its own. */
const button = (
  { t }: Texts,
  id: string,
  label: Key,
  data: { done: Key; [name: string]: string },
) => {
  const { done, ...others } = data;
  const attributes = Object.entries({
    ...others,
    done: t(done),
    cancelled: t("pages.cancelled"),
    failed: t("pages.failed"),
    unsupported: t("pages.unsupported"),
  }).map(([name, value]) => ` data-${name}="${escapeHtml(value)}"`);
  return `<button id="${id}"${attributes.join("")}>${escapeHtml(t(label))}</button>`;
};

export const approvalPage = (
  texts: Texts,
  options: {
    name: string;
    returnsTo: string;
    host: string;
    challenge: string;
  },
) => {
  const { name, returnsTo, host, challenge } = options;
  return page(
    texts,
    texts.t("pages.approvalTitle", { name }),
    `<p>${sentence(texts, "pages.approvalRequest", { name, host, returnsTo })}</p>
<p>${sentence(texts, "pages.approvalAccess")}</p>
<p>${sentence(texts, "pages.approvalWarning")}</p>
${button(texts, "approve", "pages.approve", { done: "pages.approved", host, challenge })}`,
  );
};

export const noPasskeyPage = (texts: Texts) =>
  page(
    texts,
    texts.t("pages.noPasskeyTitle"),
    `<p>${sentence(texts, "pages.noPasskeyText", { command: PASSKEY_COMMAND }, "code")}</p>`,
  );

export const enrollPage = (texts: Texts) =>
  page(
    texts,
    texts.t("pages.enrollTitle"),
    `<p>${sentence(texts, "pages.enrollText")}</p>
${button(texts, "enroll", "pages.enroll", { done: "pages.enrolled" })}`,
  );

export const errorPage = (texts: Texts, message: string) =>
  page(texts, texts.t("pages.errorTitle"), `<p>${escapeHtml(message)}</p>`);
