// WebKitGTK cannot play the answer:// scheme directly. Fetch through the same
// snapshot handler as images and let the native player seek within a blob.
export function mediaPlayers(doc: Document, page: string) {
  const view = doc.defaultView!
  const base = new URL(page)
  const root = new URL(`/${base.pathname.split("/")[1]}/`, base).href
  const clips = new Map<string, Promise<string>>()

  async function load(url: string, kind: string) {
    const response = await view.fetch(url, { redirect: "error" })
    if (!response.ok || !response.headers.get("Content-Type")?.startsWith(`${kind}/`)) throw Error("Invalid media")
    const blob = await response.blob()
    // On Android the frame, not the long-lived shell, must own the blob URL.
    if (view.document !== doc) throw Error("Stale answer")
    return view.URL.createObjectURL(blob)
  }

  function prepare(player: HTMLMediaElement) {
    player.autoplay = false
    if (player instanceof view.HTMLVideoElement) player.playsInline = true
    const kind = player.localName
    const sources = player.hasAttribute("src") ? [player] : player.querySelectorAll<HTMLSourceElement>(":scope > source")
    // Only fetch a second encoding if the first one fails to load or decode.
    let index = 0
    async function next() {
      while (index < sources.length && view.document === doc) {
        const source = sources[index++]
        if (!source.src?.startsWith(root)) continue
        if (source instanceof view.HTMLSourceElement) {
          if (source.type && !player.canPlayType(source.type)) continue
          if (source.media && !view.matchMedia(source.media).matches) continue
        }
        const url = source.src.split(/[?#]/, 1)[0]
        const key = `${kind}:${url}`
        const clip = clips.get(key) ?? load(url, kind)
        clips.set(key, clip)
        try {
          player.src = await clip + new URL(source.src).hash
          if (index < sources.length) player.addEventListener("error", next, { once: true })
          return
        } catch {
          // A missing file must not prevent playback of another <source>.
        }
      }
    }
    void next()
  }

  const visible = new view.IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue
      visible.unobserve(entry.target)
      prepare(entry.target as HTMLMediaElement)
    }
  })
  for (const player of doc.querySelectorAll("audio[controls],video[controls]")) visible.observe(player)
}
