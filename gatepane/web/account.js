import { call, el, fail, keyRows, main, send, time, visible } from "/common.js";
import { drawQr } from "/qr.js";

async function leave(path) {
  await send("POST", path, {});
  location.href = "/login";
}

// Connects the OpenCode app, which can't log in here. Voxpane does the same by itself.
function connector() {
  const problem = el("p", { class: "bad", role: "alert" });
  const show = el("button", { class: "button small", onclick: async () => {
    show.disabled = true;
    problem.textContent = "";
    try {
      const { url, code, expires_in } = await send("POST", "/api/connect", {});
      const link = `${url}/auth/connect/${code}`;
      const copy = el("button", { class: "button small", onclick: async () => { try { await navigator.clipboard.writeText(link); copy.textContent = "Copied"; } catch { copy.textContent = "Can't copy"; } } }, "Copy link");
      const until = new Date(Date.now() + expires_in * 1000);
      box.replaceChildren(el("div", { class: "row pair" }, drawQr(JSON.stringify({ code, urls: [url] }), "QR code for the OpenCode app"),
        el("div", {}, "Scan this in the OpenCode app", el("small", {}, `Works once, until ${time(until)}. Whoever has it can use your devbox.`)), copy));
      setTimeout(() => box.replaceChildren(offer), expires_in * 1000);
    } catch (error) { problem.textContent = error.message; }
    show.disabled = false;
  } }, "Show QR code");
  const offer = el("div", { class: "row" }, el("div", {}, "OpenCode app", el("small", {}, "Connects a phone or computer with your devbox.")), show);
  const box = el("div", { class: "rows" }, offer);
  return [el("h2", {}, "Connect an app"), box, problem];
}

async function load() {
  const me = await call("/api/me");
  main.replaceChildren(
    el("div", { class: "head" }, el("div", {}, el("h1", {}, visible(me.title)), el("p", { class: "quiet" }, `devbox ${me.account}`)),
      el("button", { class: "button small", onclick: () => leave("/api/logout").catch(fail) }, "Log out")),
    el("h2", {}, "YubiKeys"), ...await keyRows("/api", load),
    ...(me.connects ? connector() : []),
    el("h2", {}, "Logins"), el("div", { class: "rows" }, el("div", { class: "row" },
      el("div", {}, "Lost a device?", el("small", {}, "Logs out every browser and app here, so that nobody can approve with them. To disconnect them from your devbox as well, change the password of OpenCode there.")),
      el("button", { class: "button small bad", onclick: () => leave("/api/logout/all").catch(fail) }, "Log out everywhere"))));
}

load().catch(fail);
