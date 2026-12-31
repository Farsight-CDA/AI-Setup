import { el, fail, icon, main, messageOf, touch, visible } from "./common.js";
import { create, login } from "./key.js";
import type { Challenge, NewKeyChallenge } from "./types.js";

async function post<T>(path: string, body: object): Promise<T> {
  const answer = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await answer.json();
  if (!answer.ok) throw new Error(data.message);
  return data;
}

// Runs something with a security key, and shows below the button why it didn't work.
function keyButton(text: string, run: () => Promise<unknown>) {
  const problem = el("p", { class: "bad", role: "alert" });
  const button: HTMLButtonElement = el("button", { class: "button key", onclick: async () => {
    button.disabled = true;
    problem.textContent = "";
    try { await run(); } catch (error) { problem.textContent = messageOf(error); button.disabled = false; }
  } }, icon("key"), text);
  return [button, problem];
}

function drawLogin() {
  document.title = "Log in – Gatepane";
  // Only pages of this website, and only if the account can see them.
  const next = new URLSearchParams(location.search).get("next") ?? "/";
  main.replaceChildren(el("h1", {}, "Gatepane"), el("p", { class: "quiet" }, "Approve what the AI may do."),
    ...keyButton("Log in with YubiKey", async () => {
      const start = await post<Challenge>("/api/login/start", {});
      const { management } = await post<{ management: boolean }>("/api/login", await touch("Your browser asks for its PIN first.", () => login(start)));
      const known = /^\/(account|requests\/[a-z0-9]+|manage(\/[a-z0-9-]+)*)?$/.test(next) && next.startsWith("/manage") === management;
      location.href = known ? next : management ? "/manage" : "/";
    }),
    el("p", { class: "quiet small" }, "Lost it? Whoever manages Gatepane can send you a new link."));
}

async function drawSetup() {
  document.title = "Set up – Gatepane";
  const link = location.hash.slice(1);
  if (!link) throw new Error("This link isn't complete. Copy all of it.");
  const { title, management } = await post<NewKeyChallenge>("/api/link/start", { link });
  const name = el("input", { type: "text", maxlength: "40", value: management ? "" : "YubiKey" });
  main.replaceChildren(el("h1", {}, management ? "Manage Gatepane" : "Welcome, ", management ? "" : visible(title)),
    el("p", { class: "quiet" }, management ? "Your YubiKey lets you change what the AI may do in every devbox." : "Your YubiKey lets you log in and approve what the AI in your devbox may do.", " If it has no PIN yet, you choose one now."),
    el("label", { class: "quiet small" }, management ? "Your name, for this key" : "Name of this key", name),
    ...keyButton("Set up YubiKey", async () => {
      // Each try needs a challenge of its own.
      const start = await post<NewKeyChallenge>("/api/link/start", { link });
      const made = await touch("Your browser asks for its PIN first.", () => create(start));
      await post("/api/link", { link, name: name.value, ...made });
      location.replace(management ? "/manage" : "/");
    }),
    el("p", { class: "quiet small" }, "Never share this link, not even with the AI."));
}

// Somebody scanned the QR code for Voxpane with something else.
function drawApp() {
  document.title = "Voxpane – Gatepane";
  main.replaceChildren(el("h1", {}, "This is for Voxpane"), el("p", { class: "quiet" }, "Add a connection there, and scan the QR code."));
}

if (location.pathname === "/setup") drawSetup().catch(fail); else if (location.pathname === "/app") drawApp(); else drawLogin();
