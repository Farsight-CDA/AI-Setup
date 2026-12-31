// What both apps show while connecting: the progress, what is missing, and how to fix it.
import { icon } from "./statusIcon"

export interface Versions {
  app: string
  plugin: string | null
  older: "app" | "plugin"
  // Only the patch version differs.
  compatible: boolean
}
export interface ModelFailure {
  status: number | null
  network: boolean
  missing?: boolean
  versions?: Versions | null
  detail: string
  attempts: number
  elapsedMs: number
}
export interface Failure {
  kind?: string
  detail: string
  server?: string | null
  models?: ModelFailure | null
}
export interface Target {
  name: string
}
export interface Problem {
  icon: string
  title: string
  versions?: Versions
  hint?: string
  // What helps
  fix: "retry" | "pair" | "download"
  // The plugin version to accept when connecting anyway.
  accept?: string
}
export interface Step {
  label: string
  icon?: string
  quiet?: boolean
  secondary?: boolean
  run: () => unknown
}

// Logging in there connects the devbox at the same time.
const GATEPANE = "gatepane.nodes.farsight-cda.de"
export const gatepane = () => localStorage.getItem("gatepane") ?? GATEPANE

// `key` means that a security key has to log in there. Otherwise the link does that.
export type Access = { link: string; host: string; key: boolean }
/** Accepts the address of Gatepane, or a link from its account page, which is also what its QR code contains. */
export function access(text: string): Access | { error: string } {
  const value = text.trim()
  try {
    const url = new URL(/^[a-z]+:\/\//i.test(value) ? value : `https://${value}`)
    const link = url.pathname === "/app" && /^#[\w-]+$/.test(url.hash)
    const valid = url.protocol === "https:" && !url.username && !url.password && !url.search && /[.:]/.test(url.host)
    if (valid && (link || (url.pathname === "/" && !url.hash))) return { link: link ? url.href : url.origin, host: url.host, key: !link }
  } catch {
    // Neither of both
  }
  return { error: "This is neither the address of Gatepane nor a link from there." }
}

export function problem(target: Target, failure: Failure): Problem {
  const { models } = failure
  const versions = models?.versions
  if (models?.missing) return { icon: "plug", title: "This isn’t a devbox", hint: "Voxpane needs the plugin that comes with the devbox.", fix: "retry" }
  if (versions) {
    const accept = versions.compatible ? versions.plugin ?? undefined : undefined
    return versions.older === "app"
      ? { icon: "plug", title: "Update Voxpane", versions, fix: "download", accept }
      : { icon: "plug", title: "Update the devbox", versions, fix: "retry", accept }
  }
  if (failure.kind === "denied" || models?.status === 401 || models?.status === 403) {
    return { icon: "locked", title: `Connect ${target.name} again`, fix: "pair" }
  }
  if (failure.kind === "offline" || models?.network) return { icon: "offline", title: `Can’t reach ${target.name}`, fix: "retry" }
  return { icon: "models", title: `Can’t open ${target.name}`, hint: failure.detail, fix: "retry" }
}

export function create<K extends keyof HTMLElementTagNameMap>(tag: K, name = "", ...children: (Node | string)[]) {
  const element = document.createElement(tag)
  if (name) element.className = name
  element.append(...children)
  return element
}

function mark() {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg")
  svg.setAttribute("viewBox", "0 0 100 100")
  for (const [fill, d] of [
    ["#b987ff", "M12 21H34L59 78H38Z"], ["#ff805c", "M38 78L64 21H88L61 78Z"], ["#ffd597", "M64 21L88 21L76 46H53Z"],
  ]) {
    const path = document.createElementNS(svg.namespaceURI, "path")
    path.setAttribute("fill", fill)
    path.setAttribute("d", d)
    svg.append(path)
  }
  return svg
}

/** Voxpane on one side, the target on the other. */
export function bridge(target: string, state: "busy" | "done" | "failed") {
  const wire = create("span", "wire")
  if (state === "busy") wire.append(create("i"), create("i"), create("i"))
  else wire.append(icon(state === "done" ? "check" : "cancel"))
  const art = create("div", `bridge ${state}`, create("span", "", mark()), wire, create("span", "", icon(target)))
  art.setAttribute("aria-hidden", "true")
  return art
}

function comparison({ app, plugin, older }: Versions) {
  const side = (name: string, version: string, old: boolean) =>
    create("span", old ? "old" : "", create("small", "", name), create("b", "", version))
  return create("div", "versions",
    side("Voxpane", app, older === "app"), side("Devbox", plugin ?? "Unknown", older === "plugin"))
}

export function buttons(choices: Step[]) {
  return create("div", "choices", ...choices.map(({ label, icon: name, quiet, secondary, run }) => {
    const button = create("button", quiet ? "quiet" : secondary ? "" : "primary", ...(name ? [icon(name)] : []), label)
    button.type = "button"
    button.onclick = () => void run()
    return button
  }))
}

function details({ server, models, detail }: Failure) {
  const list = create("dl")
  const row = (key: string, value: string) => list.append(create("dt", "", key), create("dd", "", value))
  if (server) row("Server", server.replace(/^https?:\/\//, ""))
  row("Response", models?.detail ?? detail)
  if (models) row("Attempts", `${models.attempts} in ${(models.elapsedMs / 1000).toFixed(1)} s`)
  return create("details", "", create("summary", "", "Technical details"), list)
}

export function showWaiting(view: HTMLElement, name: string, target: string, choices: Step[], note = "") {
  const body = create("div", "message", bridge(target, "busy"), create("h1", "", name))
  if (note) body.append(create("p", "", note))
  body.setAttribute("role", "status")
  view.replaceChildren(body, buttons(choices))
}

export function showProblem(view: HTMLElement, found: Problem, failure: Failure | null, choices: Step[]) {
  const body = create("div", "message", bridge(found.icon, "failed"), create("h1", "", found.title))
  body.setAttribute("role", "alert")
  if (found.versions) body.append(comparison(found.versions))
  if (found.hint) body.append(create("p", "", found.hint))
  view.replaceChildren(body, buttons(choices))
  // A missing or old plugin needs no further explanation.
  const vague = found.fix === "retry" && found.icon !== "plug"
  if (failure && vague) view.append(details(failure))
}
