// What the user approves: a request in Gatepane, or something that OpenCode asks before it does it.
export interface Approval {
  // Who wants to know
  from: string
  title: string
  details: string
  // What will be done, exactly as it is sent
  text: string
  body?: string
  // What the agent says about it. Nothing checks this.
  note?: string | null
  // Needs a security key
  strict?: boolean
  secret?: { fields: string[]; asked: string[] }
  // Where to see files and everything else that is missing here
  link?: string
}

// Nothing can hide from the user behind characters that are invisible or change the direction of the text.
const HIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb]|\udb40[\udc00-\udfff]/g

function visible(text: string) {
  const out = document.createDocumentFragment()
  let at = 0
  for (const { 0: found, index } of text.matchAll(HIDDEN)) {
    const mark = document.createElement("mark")
    mark.title = "Invisible character"
    mark.textContent = `U+${found.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`
    out.append(text.slice(at, index), mark)
    at = index + found.length
  }
  out.append(text.slice(at))
  return out
}

// Only adds line breaks between the parts, so numbers and texts stay exactly as they are sent.
export function indentJson(text: string) {
  try { JSON.parse(text) } catch { return text }
  let out = "", depth = 0
  const line = () => "\n" + "  ".repeat(depth)
  for (const [part] of text.matchAll(/"(?:[^"\\]|\\.)*"|[{[]\s*[}\]]|[{}[\],:]|[^\s{}[\],:"]+/g)) {
    if (part === "{" || part === "[") { depth++; out += part + line() }
    else if (part === "}" || part === "]") { depth--; out += line() + part }
    else if (part === ",") out += part + line()
    else if (part === ":") out += ": "
    else out += /^[{[]/.test(part) ? part[0] + part[part.length - 1] : part
  }
  return out
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", ...children: (Node | string)[]) {
  const node = document.createElement(tag)
  node.className = className
  node.append(...children)
  return node
}

const SPANS = [["hour", "1 hour"], ["day", "1 day"]]

/** The content of the dialog. "span" gives how long a secret can be used, if it's about one. */
export function approvalView({ title, details, text, body, note, secret, link }: Approval, website: (link: string) => void) {
  const view = element("div", "question-field approval", element("p", "question-text", visible(title)))
  const scroll = element("div", "question-options")
  if (note) scroll.append(element("div", "approval-note", element("small", "", "The AI says"), visible(note)))
  if (details) scroll.append(element("p", "approval-details", visible(details)))
  if (text) scroll.append(element("pre", "", visible(text)))
  if (body) scroll.append(element("pre", "", visible(indentJson(body))))
  if (link) {
    const open = element("button", "approval-link", "See everything in Gatepane")
    open.onclick = () => website(link)
    scroll.append(open)
  }
  if (secret) {
    const names = secret.fields.map(name => element("li", "", visible(name), ...(secret.asked.includes(name) ? [element("small", "", "Asked for this")] : [])))
    scroll.append(element("p", "approval-details", "The AI in your devbox can read:"), element("ul", "", ...names))
  }
  view.append(scroll)
  const spans = element("div", "approval-spans")
  if (secret) {
    spans.setAttribute("role", "radiogroup")
    spans.setAttribute("aria-label", "How long the AI may use it")
    spans.append(...SPANS.map(([value, label], i) => {
      const input = element("input")
      Object.assign(input, { type: "radio", name: "approval-span", value, checked: i === 0 })
      return element("label", "", input, element("span", "", label))
    }))
    view.append(spans)
  }
  return { view, scroll, span: () => spans.querySelector<HTMLInputElement>("input:checked")?.value }
}

export interface Elsewhere { count: number; expired: boolean }

/** A bar about what waits for other conversations. It looks like a minimized question. */
export function showElsewhere(bar: HTMLElement, waiting: Elsewhere | null) {
  bar.hidden = !waiting
  if (!waiting) return
  const { count, expired } = waiting
  const [title, note, label] = expired ? ["Log in to Gatepane again", "Your login has ended", "Log in"]
    : [count === 1 ? "1 approval" : `${count} approvals`, "From outside your open conversations", "Look"]
  const mark = element("i", "", "?")
  mark.setAttribute("aria-hidden", "true")
  bar.replaceChildren(mark, element("span", "", element("b", "", title), element("small", "", note)), element("strong", "", label))
}
