// Runs in the browser, on the approval and passkey pages.

const status = document.querySelector("#status");

const encode = (buffer) =>
  btoa(String.fromCharCode(...new Uint8Array(buffer)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");

const decode = (text) =>
  Uint8Array.from(
    atob(text.replaceAll("-", "+").replaceAll("_", "/")),
    (character) => character.charCodeAt(0),
  );

async function post(path, body) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const answer = await response.json();
  if (!response.ok) throw new Error(answer.error);
  return answer;
}

async function approve({ host, challenge }) {
  const { id, response } = await navigator.credentials.get({
    publicKey: {
      challenge: decode(challenge),
      rpId: host,
      userVerification: "required",
    },
  });
  const { redirect } = await post("/approve", {
    request: location.search.slice(1),
    challenge,
    assertion: {
      id,
      clientDataJSON: encode(response.clientDataJSON),
      authenticatorData: encode(response.authenticatorData),
      signature: encode(response.signature),
    },
  });
  location.replace(redirect);
  return "Approved. Taking you back.";
}

async function enroll() {
  const code = location.hash.slice(1);
  const { challenge, host, user } = await post("/enroll/start", { code });
  const { id, response } = await navigator.credentials.create({
    publicKey: {
      challenge: decode(challenge),
      rp: { id: host, name: "hilo" },
      user: { id: decode(user), name: host, displayName: host },
      pubKeyCredParams: [-7, -257].map((alg) => ({ type: "public-key", alg })),
      authenticatorSelection: {
        residentKey: "required",
        requireResidentKey: true,
        userVerification: "required",
      },
      attestation: "none",
    },
  });
  await post("/enroll/finish", {
    code,
    challenge,
    registration: {
      id,
      clientDataJSON: encode(response.clientDataJSON),
      attestationObject: encode(response.attestationObject),
    },
  });
  history.replaceState(null, "", location.pathname);
  return "Passkey added. You can close this page.";
}

for (const [selector, action] of [
  ["#approve", approve],
  ["#enroll", enroll],
]) {
  const button = document.querySelector(selector);
  button?.addEventListener("click", async () => {
    button.disabled = true;
    status.textContent = "";
    try {
      status.textContent = await action(button.dataset);
    } catch (error) {
      button.disabled = false;
      status.textContent =
        error.name === "NotAllowedError"
          ? "The passkey was cancelled, or none was found."
          : error.message;
    }
  });
}
