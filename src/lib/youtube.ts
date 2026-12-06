// YouTube videos in a pane: reading links, timestamps, and the players that
// are open right now. The player is YouTube's own embed, driven through its
// postMessage protocol, so no YouTube script runs in the app itself.

export const EMBED_ORIGIN = 'https://www.youtube-nocookie.com'

/** A video, a playlist, or a video within a playlist: one of `id` and `list`
 *  is always there. */
export interface VideoRef {
  id?: string
  list?: string
  /** Seconds into the video, from a `t=` or `start=` in the link. */
  start?: number
}

const ID = /^[\w-]{11}$/
const LIST = /^[\w-]{2,}$/

/** Seconds from `754`, `754s`, `12m34s` or `1h2m3s`. */
function seconds(t: string | null): number | undefined {
  if (!t) return undefined
  if (/^\d+s?$/.test(t)) return parseInt(t, 10)
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(t)
  if (!m) return undefined
  return Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0)
}

/** The video or playlist a YouTube link points at, or null for anything else. */
export function parseYouTube(text: string): VideoRef | null {
  let url: URL
  try {
    url = new URL(text.trim())
  } catch {
    return null
  }
  const host = url.hostname.replace(/^(www|m|music)\./, '')
  let id: string | null = null
  if (host === 'youtu.be') id = url.pathname.slice(1)
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    if (url.pathname === '/watch') id = url.searchParams.get('v')
    else id = /^\/(?:embed|shorts|live|v)\/([^/]+)/.exec(url.pathname)?.[1] ?? null
  }
  else return null
  // `/embed/videoseries?list=…` is a playlist's embed, not a video.
  if (!id || id === 'videoseries' || !ID.test(id)) id = null
  const param = url.searchParams.get('list')
  const list = param && LIST.test(param) ? param : undefined
  if (!id && !list) return null
  const start = id ? seconds(url.searchParams.get('t') ?? url.searchParams.get('start')) : undefined
  return { ...(id && { id }), ...(list && { list }), ...(start !== undefined && { start }) }
}

/** 754 → "12:34", 3723 → "1:02:03". */
export function clock(total: number): string {
  const s = Math.max(0, Math.floor(total))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const two = (n: number) => String(n).padStart(2, '0')
  return h ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`
}

/** A link that opens the video at that moment, here or on YouTube. */
export function timestampUrl(id: string, at: number, list?: string): string {
  return `https://youtu.be/${id}?${list ? `list=${list}&` : ''}t=${Math.floor(at)}`
}

/** The player's address. A playlist with no video chosen starts at its first. */
export function embedUrl(ref: VideoRef, autoplay = false): string {
  const params = new URLSearchParams({ enablejsapi: '1', rel: '0', playsinline: '1', origin: location.origin })
  if (ref.id && ref.start) params.set('start', String(Math.floor(ref.start)))
  if (ref.list) params.set('list', ref.list)
  if (ref.list && !ref.id) params.set('listType', 'playlist')
  if (autoplay) params.set('autoplay', '1')
  return `${EMBED_ORIGIN}/embed/${ref.id ?? 'videoseries'}?${params}`
}

/** The playlist's title, or the video's, from YouTube's oEmbed endpoint. */
export async function fetchTitle(ref: VideoRef): Promise<string | null> {
  const page = ref.list ? `https://www.youtube.com/playlist?list=${ref.list}` : `https://www.youtube.com/watch?v=${ref.id}`
  try {
    const res = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(page)}`)
    if (!res.ok) return null
    const body = (await res.json()) as { title?: string }
    return body.title?.trim() || null
  } catch {
    return null
  }
}

/** What a playlist's list needs to know about one of its videos. `blocked`
 *  is a video whose owner only lets it play on YouTube itself. */
export interface VideoInfo {
  title?: string
  blocked?: boolean
}

const infos = new Map<string, Promise<VideoInfo>>()

/** A video's title and whether it can play here, asked of YouTube once. */
export function videoInfo(id: string): Promise<VideoInfo> {
  let info = infos.get(id)
  if (!info) {
    info = fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}`)
      .then(async (res): Promise<VideoInfo> => {
        // YouTube answers 401 for a video that may not be embedded.
        if (res.status === 401 || res.status === 403) return { blocked: true }
        if (!res.ok) return {}
        const body = (await res.json()) as { title?: string }
        return { title: body.title?.trim() || undefined }
      })
      .catch(() => {
        // Offline, say: ask again next time.
        infos.delete(id)
        return {}
      })
    infos.set(id, info)
  }
  return info
}

/** The same video on YouTube's own site. */
export function watchUrl(id: string, list?: string): string {
  return `https://www.youtube.com/watch?v=${id}${list ? `&list=${list}` : ''}`
}

// ---- Open players ----------------------------------------------------------

export interface Player {
  itemId: string
  /** The video playing now; empty until a playlist has said which is first. */
  videoId: string
  list?: string
  time(): number
  playing(): boolean
  command(func: 'playVideo' | 'pauseVideo' | 'seekTo' | 'playVideoAt', args?: unknown[]): void
  /** Plays another video, of the same playlist if there is one, from `start`. */
  load(videoId: string, start?: number): void
}

const players = new Map<string, Player>()
/** Item ids of visible players, most recently shown last. */
let shown: string[] = []

export function registerPlayer(p: Player) {
  players.set(p.itemId, p)
  return () => {
    players.delete(p.itemId)
    shown = shown.filter((id) => id !== p.itemId)
  }
}

export function setPlayerShown(itemId: string, on: boolean) {
  shown = shown.filter((id) => id !== itemId)
  if (on) shown.push(itemId)
}

/** The video you are most likely taking notes on: the last one shown. */
export function currentPlayer(): Player | null {
  for (let i = shown.length - 1; i >= 0; i--) {
    const p = players.get(shown[i])
    if (p) return p
  }
  return null
}

export function playerFor(itemId: string): Player | null {
  return players.get(itemId) ?? null
}
