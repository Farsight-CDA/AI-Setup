import { call, choice, el, fail, keyRows, logo, main, messageOf, send, time, visible } from "./common.js";
import type { Action, NewLink, Person, Secret, Service, Then } from "./types.js";

const CHOICES: [Then, string][] = [["allow", "Allow"], ["approval", "Tap"], ["yubikey", "YubiKey"], ["deny", "Block"]];
const API = "/api/manage";
const id = location.pathname.match(/^\/manage\/services\/([a-z0-9-]+)$/)?.[1];

const heading = (title: string, text: string) => el("div", { class: "head" }, el("div", {}, el("h1", {}, title), el("p", { class: "quiet" }, text)));
const back = () => el("a", { class: "quiet small", href: "/manage" }, "← Services");

const rule = (name: string, text: string, small: string, then: Then, problem = "") => el("div", { class: "row" },
  el("div", {}, visible(text), el("small", { class: problem ? "bad" : "quiet" }, visible(problem || small))), choice(name, text, CHOICES, then));

// A form whose bar only shows up once something changed.
function settings(save: (data: FormData) => Promise<unknown>, ...parts: (Node | string)[]) {
  const status = el("p", { class: "grow bad", role: "alert" });
  const button = el("button", { class: "button go" }, "Save");
  const bar = el("div", { class: "bar", hidden: true }, status, el("button", { type: "button", class: "button plain", onclick: () => load() }, "Discard"), button);
  const form: HTMLFormElement = el("form", {
    class: "wide",
    oninput: () => { bar.hidden = false; },
    onsubmit: async (event) => {
      event.preventDefault();
      button.disabled = true;
      status.textContent = "";
      try { await save(new FormData(form)); await load(); } catch (error) { status.textContent = messageOf(error); button.disabled = false; }
    },
  }, ...parts, bar);
  form.style.padding = "0";
  return form;
}

// All services

async function loadServices() {
  const { services } = await call<{ services: Service[] }>(`${API}/services`);
  document.title = "Services – Gatepane";
  const count = (service: Service, ...then: Then[]) => service.actions.filter((a) => then.includes(a.then)).length;
  main.replaceChildren(
    heading("Services", "What the AI can reach through Gatepane, in every devbox."),
    ...services.map((s) => el("a", { class: "card", href: `/manage/services/${s.id}` }, el("div", { class: "head" }, logo(s.title, true),
      el("div", {}, el("b", {}, s.title), el("p", { class: "quiet small" }, s.description)),
      s.key_found ? el("span", { class: "quiet small" }, `${count(s, "allow")} allowed, ${count(s, "approval", "yubikey")} ask, ${count(s, "deny")} blocked`) : el("span", { class: "bad small" }, "Key missing")))));
  if (!services.length) main.append(el("p", { class: "quiet" }, "No services are configured in gatepane.yaml."));
}

// One service

const rules = (actions: Action[]) => [{ title: "View", reads: true }, { title: "Create, change and delete", reads: false }]
  .map(({ title, reads }) => ({ title, some: actions.filter((a) => a.reads === reads) }))
  .filter(({ some }) => some.length)
  .flatMap(({ title, some }) => [el("p", { class: "group" }, title), el("div", { class: "rows" }, ...some.map((a) => rule(`action:${a.name}`, a.text, a.details, a.then)))]);

async function loadService() {
  const { title, actions, key_found } = await call<Service>(`${API}/services/${id}`);
  document.title = `${title} – Gatepane`;
  main.replaceChildren(settings((data) => send("PUT", `${API}/services/${id}`, {
    actions: Object.fromEntries(actions.map(({ name }) => [name, data.get(`action:${name}`)])),
  }),
  back(),
  el("div", { class: "head" }, logo(title, true), el("div", {}, el("h1", {}, title), el("p", { class: "quiet" }, "Applies to every devbox. Saving cancels its waiting requests, and the AI has to ask again."))),
  key_found ? "" : el("p", { class: "bad" }, "The service key is missing. Requests are blocked until the key file is restored and Gatepane restarts."),
  ...rules(actions)));
}

// Secrets

async function loadSecrets() {
  const { secrets, problems } = await call<{ secrets: Secret[]; problems: string[] }>(`${API}/secrets`);
  document.title = "Secrets – Gatepane";
  main.replaceChildren(settings(async (data) => {
    const changed = secrets.filter((s, i) => data.get(`secret:${i}`) !== s.then).map((s) => ({ source: s.source, entry: s.entry, name: s.name, then: data.get(`secret:${secrets.indexOf(s)}`) }));
    return changed.length ? send("PUT", `${API}/secrets`, { secrets: changed }) : null;
  },
  heading("Secrets", "What the AI can read itself, in every devbox. With Tap and YubiKey, whoever approves chooses for how long. Changing a secret cancels its waiting requests, and blocking it also ends access that was approved."),
  ...problems.map((problem) => el("p", { class: "bad" }, problem)),
  secrets.length ? el("div", { class: "rows" }, ...secrets.map((s, i) => rule(`secret:${i}`, s.name, s.fields.join(", "), s.then, s.problem)))
    : el("p", { class: "quiet" }, "There are none. Where they come from is set in Gatepane's configuration.")));
}

// People

async function loadPeople(link?: NewLink & { id: string }) {
  const { people } = await call<{ people: Person[] }>(`${API}/people`);
  document.title = "People – Gatepane";
  const management = people.find((p) => p.id === "management")!;
  const row = (p: Person) => {
    const problem = el("small", { class: "bad", role: "alert" });
    const own = p === management;
    const button: HTMLButtonElement = el("button", { class: p.keys ? "button small" : "button go small", onclick: async () => {
      button.disabled = true;
      problem.textContent = "";
      try { await loadPeople({ id: p.id, ...await send<NewLink>("POST", `${API}/people/${p.id}/link`, {}) }); } catch (error) { problem.textContent = messageOf(error); button.disabled = false; }
    } }, p.keys && !own ? "Reset" : "Create link");
    const state = own ? "Somebody else who should change these settings" : p.keys ? `devbox ${p.id}, ${p.keys === 1 ? "1 key" : `${p.keys} keys`}` : `devbox ${p.id}, no key yet`;
    if (link?.id !== p.id) {
      return el("div", { class: "row" }, el("div", {}, own ? "Invite" : visible(p.title), el("small", { class: p.keys ? "quiet" : "warn" }, state, p.link_until ? `, link until ${time(p.link_until)}` : ""), problem), button);
    }
    const copy: HTMLButtonElement = el("button", { class: "button go small", onclick: async () => { try { await navigator.clipboard.writeText(link.url); copy.textContent = "Copied"; } catch { copy.textContent = "Can't copy"; } } }, "Copy");
    return el("div", { class: "row" }, el("div", {}, own ? "Invite" : visible(p.title), el("small", { class: "warn" }, `Works once, until ${time(link.until)}`), el("pre", {}, link.url),
      el("small", {}, own ? "Whoever uses it first can change everything here." : `Send it to ${p.title} directly. Whoever uses it first can approve in this devbox.`)), copy);
  };
  main.replaceChildren(
    heading("People", "Everyone with a devbox. They only see and approve requests from their own."),
    el("div", { class: "rows" }, ...people.filter((p) => p !== management).map(row)),
    el("p", { class: "quiet small" }, "Reset removes somebody's keys and logs them out, for example after they lost their YubiKey."),
    el("h2", {}, "Management"), el("p", { class: "quiet" }, "These keys can change everything here, but approve nothing."),
    ...await keyRows(API, () => loadPeople()), el("div", { class: "rows" }, row(management)));
}

const page = { "/manage/secrets": loadSecrets, "/manage/people": loadPeople }[location.pathname] ?? (id ? loadService : loadServices);
const current = page === loadSecrets || page === loadPeople ? location.pathname : "/manage";
document.querySelector(`.side a[href="${current}"]`)!.setAttribute("aria-current", "page");
document.getElementById("logout")!.addEventListener("click", () => send("POST", `${API}/logout`, {}).then(() => { location.href = "/login"; }, fail));
const load = () => page();
load().catch(fail);
