import { call, el, fail, icon, keyRows, logo, main, messageOf, send, serviceLogo, time, visible } from "./common.js";
import type { Action, NewLink, Person, Secret, Service, Then } from "./types.js";

const API = "/api/manage";
const levels: Record<Then, { label: string; symbol: Parameters<typeof icon>[0]; description: string }> = {
  allow: { label: "Allow", symbol: "check", description: "The AI can do this without asking." },
  approval: { label: "Ask", symbol: "ask", description: "The person using the devbox must approve." },
  yubikey: { label: "YubiKey", symbol: "key", description: "Approval also requires touching a security key." },
  deny: { label: "Block", symbol: "block", description: "Gatepane refuses the request." },
};
const modes = Object.keys(levels) as Then[];
const heading = (title: string, text: string, initial?: HTMLElement) => el("div", { class: "head" }, initial ?? "",
  el("div", {}, el("h1", {}, visible(title)), el("p", { class: "quiet" }, text)));
const warning = (text: string) => el("div", { class: "warning" }, icon("warning"), el("span", {}, visible(text)));
const button = (style: string, click: () => void, ...children: (Node | string)[]) =>
  el("button", { class: `button small ${style}`, type: "button", onclick: click }, ...children);

// Keep the dialog open on failure so the user can retry or return to the draft.
function show(title: string, content: Node[], confirm?: { label: string; run: () => Promise<void>; back?: string }) {
  const error = el("p", { class: "bad", role: "alert" });
  const close = button("plain", () => dialog.close(), icon("close"));
  close.setAttribute("aria-label", "Close");
  const back = button("", () => dialog.close(), confirm?.back ?? (confirm ? "Cancel" : "Close"));
  const footer = el("div", { class: "actions" }, back);
  const dialog = el("dialog", { class: "modal", "aria-labelledby": "dialog-title" },
    el("div", { class: "head" }, el("h2", { id: "dialog-title" }, visible(title)), close),
    ...content, error, footer);
  if (confirm) {
    const submit = button("go", async () => {
      submit.disabled = back.disabled = close.disabled = true;
      error.textContent = "";
      try {
        await confirm.run();
        dialog.close();
      } catch (problem) {
        error.textContent = messageOf(problem);
        submit.disabled = back.disabled = close.disabled = false;
      }
    }, confirm.label);
    dialog.oncancel = (event) => { if (submit.disabled) event.preventDefault(); };
    footer.append(submit);
  }
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  dialog.showModal();
}

function guide() {
  show("Rule guide", [
    ...modes.map((mode) => el("div", { class: "guide" },
      el("b", { class: mode }, icon(levels[mode].symbol), levels[mode].label), el("p", {}, levels[mode].description))),
    el("p", {}, "For secrets, Ask and YubiKey let the person grant access to all fields for one hour or one day, in their devbox only."),
  ]);
}

type Rule = Action | Secret;
type Draft<T extends Rule> = { item: T; next: Then };
const titleOf = (item: Rule) => "text" in item ? item.text : item.name;

function description(item: Rule) {
  if ("text" in item) {
    return el("details", {}, el("summary", {}, icon("more"), el("span", {}, visible(item.text))),
      el("p", {}, visible(item.details || item.name)));
  }
  return el("div", { class: "identity" }, icon("lock"), el("div", {}, el("span", { class: "text" }, visible(item.name)),
    el("small", { class: "quiet text" }, visible(item.fields.join(", "))),
    item.problem ? el("small", { class: "bad" }, visible(`${item.problem} (${item.source} / ${item.entry})`)) : ""));
}

function filterRules(rows: HTMLElement[]) {
  const controls = el("div", { class: "filters", role: "group", "aria-label": "Filter actions" });
  for (const kind of ["All", "Read", "Write"]) {
    const matches = (row: HTMLElement) => kind === "All" || row.dataset.kind === kind;
    const filter = button("", () => {
      for (const option of controls.children) option.setAttribute("aria-pressed", String(option === filter));
      for (const row of rows) row.hidden = !matches(row);
    }, kind, el("small", {}, String(rows.filter(matches).length)));
    filter.setAttribute("aria-pressed", String(kind === "All"));
    filter.disabled = !rows.some(matches);
    controls.append(filter);
  }
  return controls;
}

const warnOnLeave = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };

// Filtering hides rows without removing their choices from the review or the saved rules.
function editor<T extends Rule>(items: T[], service: Service | null, save: (rows: Draft<T>[]) => Promise<unknown>) {
  const drafts = items.map((item) => ({ item, next: item.then }));
  const count = el("strong", { "aria-live": "polite" });
  const status = el("p", { class: "saved", role: "status" });
  const bar = el("div", { class: "bar", hidden: true },
    el("div", { class: "grow" }, count, el("small", { class: "quiet" }, "Applies to all devboxes")),
    button("plain", discard, "Discard"), button("go", review, "Review changes", icon("next")));
  const rows = drafts.map((draft, index) => {
    const { item } = draft;
    const cells = modes.map((mode) => {
      const { label, description } = levels[mode];
      return el("label", { class: `cell ${mode}`, title: `${label} · ${description}` },
        el("input", { type: "radio", name: `rule-${index}`, value: mode, checked: mode === item.then,
          "aria-label": label, autocomplete: "off", onchange: () => { draft.next = mode; update(); } }),
        el("span", {}, el("i", {}, icon("check")), el("b", {}, label)));
    });
    return el("div", { class: "rule grid", role: "radiogroup", "aria-label": titleOf(item),
      "data-kind": "reads" in item ? (item.reads ? "Read" : "Write") : "Secret" }, description(item), ...cells);
  });
  const tools = el("div", { class: "tools" }, service ? filterRules(rows) : el("h2", {}, "Secret access"),
    status, button("plain", guide, icon("help"), "Rule guide"));
  const header = el("div", { class: "grid labels" }, el("b", {}, service ? "Action" : "Secret & fields"),
    ...modes.map((mode) => el("span", { class: mode }, icon(levels[mode].symbol), levels[mode].label)));
  return el("section", { class: "editor" }, tools, el("div", { class: "rows" }, header, ...rows), bar);

  function update() {
    status.textContent = "";
    let changes = 0;
    drafts.forEach(({ item, next }, i) => {
      rows[i].classList.toggle("changed", item.then !== next);
      if (item.then !== next) changes++;
    });
    count.textContent = `${changes} unsaved ${changes === 1 ? "change" : "changes"}`;
    bar.hidden = !changes;
    if (changes) window.addEventListener("beforeunload", warnOnLeave);
    else window.removeEventListener("beforeunload", warnOnLeave);
  }

  function discard() {
    drafts.forEach((draft, i) => {
      draft.next = draft.item.then;
      rows[i].querySelector<HTMLInputElement>(`input[value="${draft.next}"]`)!.checked = true;
    });
    update();
  }

  function review() {
    const changes = drafts.filter(({ item, next }) => item.then !== next);
    const diffs = changes.map(({ item, next }) => el("div", { class: "diff" },
      el("div", { class: "text" }, visible(titleOf(item)),
        "problem" in item && item.problem ? el("small", {}, visible(`${item.source} / ${item.entry}`)) : ""),
      el("span", {}, levels[item.then].label, icon("next"), el("strong", { class: next }, levels[next].label))));
    show("Review changes", [
      el("p", {}, visible(service?.title ?? "Secrets"), " · All devboxes"),
      el("div", { class: "changes" }, ...diffs),
      warning(service ? `Saving cancels pending requests for ${service.title}. The AI will have to ask again.`
        : "Saving cancels pending requests for changed secrets. Blocking a secret also revokes existing access."),
    ], { label: "Save changes", back: "Back to editing", run: async () => {
      await save(drafts);
      for (const draft of changes) draft.item.then = draft.next;
      update();
      status.textContent = "Changes saved";
    } });
  }
}

function servicePage(service: Service, back: boolean) {
  const { id, title, actions, key_found } = service;
  document.title = `${title} – Gatepane`;
  main.replaceChildren(
    back ? el("a", { class: "quiet", href: "/manage" }, "← Services") : "",
    heading(title, "Service rules apply to every devbox.", serviceLogo(title, true)),
    key_found ? "" : warning(`${title} is unavailable. Requests are blocked until the service key is restored and Gatepane restarts.`),
    editor(actions, service, (rows) => send("PUT", `${API}/services/${id}`, {
      actions: Object.fromEntries(rows.map(({ item, next }) => [item.name, next])),
    })));
}

async function loadServices() {
  const id = location.pathname.match(/^\/manage\/services\/([a-z0-9-]+)$/)?.[1];
  if (id) return servicePage(await call<Service>(`${API}/services/${id}`), true);
  const { services } = await call<{ services: Service[] }>(`${API}/services`);
  if (services.length === 1) return servicePage(services[0], false);
  document.title = "Services – Gatepane";
  main.replaceChildren(heading("Services", "Service rules apply to every devbox."));
  if (!services.length) main.append(el("p", { class: "quiet" }, "No services are configured in gatepane.yaml."));
  for (const service of services) {
    const summary = modes.map((mode) => `${levels[mode].label} ${service.actions.filter((a) => a.then === mode).length}`).join(" · ");
    main.append(el("a", { class: "card service", href: `/manage/services/${service.id}` },
      serviceLogo(service.title, true), el("div", { class: "grow" }, el("h2", {}, visible(service.title)),
        el("p", { class: "quiet" }, visible(service.description))),
      service.key_found ? el("span", { class: "quiet" }, summary) : el("span", { class: "bad" }, "Key missing"), icon("more")));
  }
}

async function loadSecrets() {
  const { secrets, problems } = await call<{ secrets: Secret[]; problems: string[] }>(`${API}/secrets`);
  document.title = "Secrets – Gatepane";
  main.replaceChildren(heading("Secrets", "These rules govern which secrets the AI can read directly in each devbox."),
    ...problems.map(warning),
    secrets.length ? editor(secrets, null, (rows) => send("PUT", `${API}/secrets`, {
      secrets: rows.filter(({ item, next }) => item.then !== next)
        .map(({ item: { source, entry, name }, next }) => ({ source, entry, name, then: next })),
    })) : el("p", { class: "quiet" }, "No secrets are available. Sources are configured in gatepane.yaml."));
}

function personRow(person: Person) {
  const { title, id, keys, link_until } = person;
  const action = keys ? "Reset sign-in" : link_until ? "Replace link" : "Create link";
  const state = `${keys} ${keys === 1 ? "key" : "keys"}${link_until ? ` · Link valid until ${time(link_until)}` : ""}`;
  const row = el("div", { class: "person" }, el("div", { class: "row" }, logo(title),
    el("div", {}, visible(title), el("small", {}, `Devbox ${id} · ${state}`)),
    button("", invite, action)));
  return row;

  function invite() {
    const effect = keys ? `Gatepane will immediately remove all of ${title}’s registered security keys and sign them out on every device. Their devbox and permissions stay unchanged.`
      : link_until ? "The previous setup link will stop working immediately." : "Create a one-time link to register a security key.";
    show(`${action}: ${title}`, [el("p", {}, visible(effect)),
      warning(`Only share the new link with ${title}. Whoever uses it first can register a key and approve requests for devbox ${id}. It expires in 24 hours.`)],
    { label: keys ? "Reset and create link" : action, run: async () => {
      const link = await send<NewLink>("POST", `${API}/people/${id}/link`, {});
      const copy = button("go", async () => {
        try { await navigator.clipboard.writeText(link.url); copy.textContent = "Copied"; }
        catch { copy.textContent = "Copy manually"; }
      }, "Copy link");
      const updated = personRow({ ...person, keys: 0, link_until: link.until });
      const offer = el("div", { class: "row link" },
        el("div", {}, el("small", { class: "warn" }, `Share privately. Works once, until ${time(link.until)}.`), el("pre", {}, link.url)),
        copy, button("plain", () => offer.remove(), "Hide"));
      main.querySelector(".link")?.remove();
      updated.append(offer);
      row.replaceWith(updated);
    } });
  }
}

async function loadPeople() {
  const [{ people }, keys] = await Promise.all([call<{ people: Person[] }>(`${API}/people`), keyRows(API, loadPeople)]);
  document.title = "People – Gatepane";
  main.replaceChildren(heading("People", "Each person approves requests for their own devbox."),
    el("div", { class: "rows" }, ...people.map(personRow)),
    el("p", { class: "quiet small" }, "If someone loses their security key, reset their sign-in to give them a new setup link."),
    el("div", { class: "section" }, el("h2", {}, "Management keys"), el("p", { class: "quiet" }, "These keys sign you in to the management account. This account cannot approve requests.")),
    ...keys);
}

const page = { "/manage/secrets": loadSecrets, "/manage/people": loadPeople }[location.pathname] ?? loadServices;
const current = page === loadServices ? "/manage" : location.pathname;
document.querySelector(`nav a[href="${current}"]`)!.setAttribute("aria-current", "page");
document.getElementById("logout")!.addEventListener("click", async () => {
  if (main.querySelector(".changed") && !confirm("Discard unsaved changes and log out?")) return;
  try {
    await send("POST", `${API}/logout`, {});
    window.removeEventListener("beforeunload", warnOnLeave);
    location.href = "/login";
  } catch (error) { main.prepend(warning(messageOf(error))); }
});
page().catch(fail);
