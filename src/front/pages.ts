import { readFileSync } from "node:fs";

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

const page = (title: string, body: string) => `<!doctype html>
<html lang="en">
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

export const approvalPage = (options: {
  name: string;
  returnsTo: string;
  host: string;
  challenge: string;
}) =>
  page(
    `Connect ${options.name}?`,
    `<p><strong>${escapeHtml(options.name)}</strong> is asking for access to <strong>${escapeHtml(options.host)}</strong>. Approving returns you to <strong>${escapeHtml(options.returnsTo)}</strong>.</p>
<p>Access means reading your texts, within lata's limits. If you let agents send, it includes that too.</p>
<p>Continue only if you started this yourself, just now. If someone sent you a link to this page, close it.</p>
<button id="approve" data-host="${escapeHtml(options.host)}" data-challenge="${escapeHtml(options.challenge)}">Approve with passkey</button>`,
  );

export const noPasskeyPage = () =>
  page(
    "Add a passkey first",
    "<p>On your Mac, run <code>npm run access -- passkey</code> in the hilo folder, and open the link it prints. Then connect again.</p>",
  );

export const enrollPage = () =>
  page(
    "Add a passkey",
    `<p>You will use this passkey to approve every new connection to your Mac.</p>
<button id="enroll">Add passkey</button>`,
  );

export const errorPage = (message: string) =>
  page("That didn't work", `<p>${escapeHtml(message)}</p>`);
