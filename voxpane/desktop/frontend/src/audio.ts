// WebKitGTK cannot play the answer:// scheme directly. Fetch through the same
// snapshot handler as images and let the native player seek within a blob.
export function audioPlayers(doc: Document, page: string) {
  const view = doc.defaultView!
  const base = new URL(page)
  const root = new URL(`/${base.pathname.split("/")[1]}/`, base).href
  const clips = new Map<string, Promise<string>>()

  async function load(url: string) {
    const response = await view.fetch(url, { redirect: "error" })
    if (!response.ok || !response.headers.get("Content-Type")?.startsWith("audio/")) throw Error("Invalid audio")
    const blob = await response.blob()
    // On Android the frame, not the long-lived shell, must own the blob URL.
    if (view.document !== doc) throw Error("Stale answer")
    return view.URL.createObjectURL(blob)
  }

  async function prepare(player: HTMLAudioElement) {
    player.autoplay = false
    const sources = player.hasAttribute("src") ? [player] : player.querySelectorAll<HTMLSourceElement>(":scope > source")
    for (const source of sources) {
      // The protocol resolves paths only. Share one blob even across fragments.
      const url = source.src?.split(/[?#]/, 1)[0]
      if (!url?.startsWith(root)) continue
      if ("type" in source && source.type && !player.canPlayType(source.type)) continue
      const clip = clips.get(url) ?? load(url)
      clips.set(url, clip)
      try {
        source.src = await clip + new URL(source.src).hash
      } catch {
        // A missing file must not prevent playback of another <source>.
        source.removeAttribute("src")
      }
    }
    player.load()
  }

  const visible = new view.IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue
      visible.unobserve(entry.target)
      void prepare(entry.target as HTMLAudioElement)
    }
  })
  for (const player of doc.querySelectorAll("audio")) {
    if (player.controls) visible.observe(player)
  }
}
