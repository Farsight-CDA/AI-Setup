import { call, el, fail, keyRows, main, messageOf, nameOf, send, time, visible } from "./common.js";
import { drawQr } from "./qr.js";
import type { AppCode, Connection, Me } from "./types.js";

async function leave(path: string) {
  await send("POST", path, {});
  location.href = "/login";
}

// Shows a QR code for an app, which works only once. `make` gives what's in it, the same as a link, and how long it works.
function connector(name: string, hint: string, warning: string, make: () => Promise<{ content: string; link: string; expires_in: number }>) {
  const problem = el("p", { class: "bad", role: "alert" });
  const show: HTMLButtonElement = el("button", { class: "button small", onclick: async () => {
    show.disabled = true;
    problem.textContent = "";
    try {
      const { content, link, expires_in } = await make();
      const copy: HTMLButtonElement = el("button", { class: "button small", onclick: async () => { try { await navigator.clipboard.writeText(link); copy.textContent = "Copied"; } catch { copy.textContent = "Can't copy"; } } }, "Copy link");
      const until = new Date(Date.now() + expires_in * 1000);
      box.replaceChildren(el("div", { class: "row pair" }, drawQr(content, `QR code for ${name}`),
        el("div", {}, `Scan this in ${name}`, el("small", {}, `Works once, until ${time(until)}. ${warning}`)), copy));
      setTimeout(() => box.replaceChildren(offer), expires_in * 1000);
    } catch (error) { problem.textContent = messageOf(error); }
    show.disabled = false;
  } }, "Show QR code");
  const offer: HTMLElement = el("div", { class: "row" }, el("div", {}, nameOf(name), el("small", {}, hint)), show);
  const box: HTMLElement = el("div", { class: "rows" }, offer);
  return [box, problem];
}

const connectors = () => [
  el("h2", {}, "Connect an app"),
  ...connector("Voxpane", "Logs in without a YubiKey on that device.", "Whoever has it can use your devbox and approve requests.", async () => {
    const { link, expires_in } = await send<AppCode>("POST", "/api/app", {});
    return { content: link, link, expires_in };
  }),
  ...connector("the OpenCode app", "Connects a phone or computer with your devbox.", "Whoever has it can use your devbox.", async () => {
    const { url, code, expires_in } = await send<Connection>("POST", "/api/connect", {});
    return { content: JSON.stringify({ code, urls: [url] }), link: `${url}/auth/connect/${code}`, expires_in };
  }),
];

async function load() {
  const me = await call<Me>("/api/me");
  main.replaceChildren(
    el("div", { class: "head" }, el("div", {}, el("h1", {}, visible(me.title)), el("p", { class: "quiet" }, `devbox ${me.account}`)),
      el("button", { class: "button small", onclick: () => leave("/api/logout").catch(fail) }, "Log out")),
    el("h2", {}, "YubiKeys"), ...await keyRows("/api", load),
    ...(me.connects ? connectors() : []),
    el("h2", {}, "Logins"), el("div", { class: "rows" }, el("div", { class: "row" },
      el("div", {}, "Lost a device?", el("small", {}, "Logs out every browser and app here, so that nobody can approve with them. To disconnect them from your devbox as well, change the password of OpenCode there.")),
      el("button", { class: "button small bad", onclick: () => leave("/api/logout/all").catch(fail) }, "Log out everywhere"))));
}

load().catch(fail);
