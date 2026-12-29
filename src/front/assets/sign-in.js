// Runs in the browser, on the approval and passkey pages. What it says comes
// from hilo, already in the user's language.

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

/** Its message is from hilo, so it can be shown. The browser's own can't. */
class HiloError extends Error {
  constructor({ error, command }) {
    super(error);
    this.command = command;
  }
}

/** hilo couldn't be reached, or its answer didn't arrive whole. */
class ConnectionError extends Error {}

/** Shows the message, with any command in it as code. */
function show({ message, command }) {
  if (!command) {
    status.textContent = message;
    return;
  }
  const [before, after] = message.split(command);
  const code = document.createElement("code");
  code.textContent = command;
  status.replaceChildren(before, code, after);
}

async function post(path, body) {
  let response;
  let answer;
  try {
    response = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    answer = await response.json();
  } catch (cause) {
    throw new ConnectionError("No answer from hilo", { cause });
  }
  if (!response.ok) throw new HiloError(answer);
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
}

for (const [selector, action] of [
  ["#approve", approve],
  ["#enroll", enroll],
]) {
  const button = document.querySelector(selector);
  button?.addEventListener("click", async () => {
    button.disabled = true;
    status.textContent = "";
    const { done, cancelled, failed, unsupported } = button.dataset;
    try {
      await action(button.dataset);
      status.textContent = done;
    } catch (error) {
      button.disabled = false;
      if (error instanceof HiloError) show(error);
      else if (error.name === "NotAllowedError") status.textContent = cancelled;
      else {
        console.error(error);
        // The rest comes from the browser, when it can't use a passkey.
        status.textContent =
          error instanceof ConnectionError ? failed : unsupported;
      }
    }
  });
}
