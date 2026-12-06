import { useEffect, useRef, useState } from 'react'
import { nameUnnamedVideo, setVideoPosition } from '../lib/library'
import type { Item } from '../lib/types'
import { EMBED_ORIGIN, embedUrl, playerFor, registerPlayer, setPlayerShown, videoInfo, watchUrl, type Player, type VideoInfo } from '../lib/youtube'
import { Icon } from './Icon'

const PLAYING = 1
/** The player's error codes for a video that is gone, or that its owner only
 *  lets play on YouTube itself. */
const UNPLAYABLE = [100, 101, 150]

const openOutside = (url: string) => (window.stillpage ? void window.stillpage.openExternal(url) : void window.open(url, '_blank', 'noopener'))

/** A YouTube video or playlist with YouTube's own controls. Remembers where
 *  you stopped (in a playlist, on which video), pauses when its tab is hidden,
 *  and lends its clock to timestamps in notes. A playlist lists its videos
 *  beside the player, to move between them. */
export function VideoView({ item, active }: { item: Item; active: boolean }) {
  const frame = useRef<HTMLIFrameElement>(null)
  const video = item.video!
  // The start time is fixed when the player loads; seeking does the rest.
  const [src, setSrc] = useState(() => embedUrl({ ...video, start: item.position }))
  // `videoId` is the one playing now: a playlist moves on by itself.
  const state = useRef({ videoId: video.id ?? '', time: item.position ?? 0, at: 0, playing: false, duration: 0, saved: 0, error: false, ids: [] as string[] })
  /** The playlist's videos in order, once the player has said. */
  const [ids, setIds] = useState<string[]>([])
  const [current, setCurrent] = useState(video.id ?? '')
  /** A video that would not play here. */
  const [blocked, setBlocked] = useState<string | null>(null)
  const [listOpen, setListOpen] = useState(true)
  const [infos, setInfos] = useState<Record<string, VideoInfo>>({})

  useEffect(() => {
    const el = frame.current
    if (!el) return
    const post = (msg: object) => el.contentWindow?.postMessage(JSON.stringify({ ...msg, id: item.id, channel: 'widget' }), EMBED_ORIGIN)
    const s = state.current
    const time = () => s.time + (s.playing ? (performance.now() - s.at) / 1000 : 0)
    const save = () => {
      s.saved = performance.now()
      // Not a video that won't play; and a lone video that wandered off to a
      // suggested one keeps its own place.
      if (!s.videoId || s.error || (!video.list && s.videoId !== video.id)) return
      const t = time()
      // Finished, or nearly: next time starts from the top.
      setVideoPosition(item.id, s.duration && t > s.duration - 15 ? 0 : Math.floor(t), s.videoId)
    }
    const player: Player = {
      itemId: item.id,
      get videoId() {
        return s.videoId
      },
      list: video.list,
      time,
      playing: () => s.playing,
      command: (func, args = []) => post({ event: 'command', func, args }),
      load: (videoId, start = 0) => {
        Object.assign(s, { videoId, time: start, at: 0, playing: false, duration: 0, error: false })
        setCurrent(videoId)
        setBlocked(null)
        setSrc(embedUrl({ id: videoId, list: video.list, start }, true))
      },
    }
    const unregister = registerPlayer(player)

    const onMessage = (e: MessageEvent) => {
      if (e.source !== el.contentWindow || e.origin !== EMBED_ORIGIN || typeof e.data !== 'string') return
      let msg: { event?: string; info?: unknown }
      try {
        msg = JSON.parse(e.data)
      } catch {
        return
      }
      if (msg.event === 'onError') {
        if (!UNPLAYABLE.includes(Number(msg.info)) || s.error) return
        Object.assign(s, { error: true, playing: false })
        setBlocked(s.videoId || null)
        // A player that starts on such a video never learns its playlist:
        // start the playlist from the top instead, and offer the rest.
        if (video.list && !s.ids.length) {
          Object.assign(s, { videoId: '', time: 0, at: 0, duration: 0 })
          setSrc(embedUrl({ list: video.list }))
        }
        return
      }
      if (msg.event !== 'infoDelivery' && msg.event !== 'initialDelivery') return
      const info = msg.info as { currentTime?: number; playerState?: number; duration?: number; videoData?: { video_id?: string }; playlist?: string[] | null } | undefined
      if (!info) return
      if (Array.isArray(info.playlist) && info.playlist.length && info.playlist.join() !== s.ids.join()) {
        s.ids = info.playlist
        setIds(info.playlist)
      }
      // The playlist moved on (or said where it starts): a new clock.
      const now = info.videoData?.video_id
      if (now && now !== s.videoId) {
        const first = !s.videoId
        Object.assign(s, { videoId: now, duration: 0, error: false, ...(!first && { time: 0, at: performance.now() }) })
        setCurrent(now)
        save()
      }
      if (typeof info.currentTime === 'number') {
        s.time = info.currentTime
        s.at = performance.now()
      }
      if (typeof info.duration === 'number' && info.duration > 0) s.duration = info.duration
      if (typeof info.playerState === 'number') {
        const was = s.playing
        s.playing = info.playerState === PLAYING
        if (s.playing) {
          s.error = false
          setBlocked(null)
        }
        if (was && !s.playing) save()
      }
      if (s.playing && performance.now() - s.saved > 10000) save()
    }
    // The player only reports its state, and its errors, to a page that says
    // it is listening.
    const listen = () => {
      post({ event: 'listening' })
      post({ event: 'command', func: 'addEventListener', args: ['onError'] })
    }
    window.addEventListener('message', onMessage)
    el.addEventListener('load', listen)
    listen()
    return () => {
      window.removeEventListener('message', onMessage)
      el.removeEventListener('load', listen)
      if (s.at) save()
      unregister()
    }
    // The playlist's current video changes under us; the player stays put.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.id, video.list])

  useEffect(() => nameUnnamedVideo(item.id), [item.id])

  useEffect(() => {
    setPlayerShown(item.id, active)
    if (!active && state.current.playing) frame.current?.contentWindow?.postMessage(JSON.stringify({ event: 'command', func: 'pauseVideo', args: [], id: item.id, channel: 'widget' }), EMBED_ORIGIN)
    return () => setPlayerShown(item.id, false)
  }, [active, item.id])

  // Titles for the list, a few at a time.
  useEffect(() => {
    let live = true
    const queue = ids.filter((id) => !infos[id])
    const next = (): void => {
      const id = queue.shift()
      if (!id || !live) return
      void videoInfo(id).then((info) => {
        if (!live) return
        setInfos((all) => ({ ...all, [id]: info }))
        next()
      })
    }
    for (let i = 0; i < 6; i++) next()
    return () => {
      live = false
    }
    // Only a new playlist starts this over, not each title as it arrives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids])

  // Keep the video that is playing in sight as the playlist moves on.
  const listEl = useRef<HTMLOListElement>(null)
  useEffect(() => {
    listEl.current?.querySelector('.current')?.scrollIntoView({ block: 'nearest' })
  }, [current, ids, listOpen])

  const index = ids.indexOf(current)
  /** Plays the playlist's nth video, or shows it on YouTube if it only plays there. */
  const play = (i: number) => {
    const id = ids[i]
    const player = playerFor(item.id)
    if (!id || !player) return
    if (infos[id]?.blocked) return openOutside(watchUrl(id, video.list))
    // A player stopped on an error has to be loaded afresh.
    if (state.current.error) player.load(id)
    else player.command('playVideoAt', [i])
  }
  /** The nearest video that way which can play here. */
  const step = (dir: 1 | -1) => {
    for (let i = index + dir; i >= 0 && i < ids.length; i += dir) if (!infos[ids[i]]?.blocked) return play(i)
  }
  const blockedAt = blocked ? ids.indexOf(blocked) : -1

  return (
    <div className="video">
      <div className="video-main">
        <div className="video-stage">
          <iframe
            ref={frame}
            src={src}
            title={item.title}
            allow="autoplay; encrypted-media; fullscreen; picture-in-picture"
            allowFullScreen
            referrerPolicy="strict-origin-when-cross-origin"
          />
        </div>
        {ids.length > 1 && listOpen && (
          <ol ref={listEl} className="video-list" aria-label="Videos in this playlist">
            {ids.map((id, i) => {
              const info = infos[id]
              return (
                <li key={id}>
                  <button
                    className={`video-entry${id === current ? ' current' : ''}${info?.blocked ? ' blocked' : ''}`}
                    aria-current={id === current || undefined}
                    title={info?.blocked ? 'Its owner only lets this video play on YouTube. Opens in your browser.' : info?.title}
                    onClick={() => play(i)}
                  >
                    <span className="video-entry-n">{i + 1}</span>
                    <span className="video-entry-title">
                      {info?.title ?? (info?.blocked ? `Video ${i + 1}` : '…')}
                      {info?.blocked && <span className="video-entry-note">Plays on YouTube only</span>}
                    </span>
                  </button>
                </li>
              )
            })}
          </ol>
        )}
      </div>
      {blocked && (
        <p className="video-blocked" role="status">
          <span>{blockedAt >= 0 ? `Video ${blockedAt + 1}` : 'This video'} can only be played on YouTube: its owner doesn't allow it anywhere else.</span>
          <button className="btn small" onClick={() => openOutside(watchUrl(blocked, video.list))}>
            Open on YouTube
          </button>
        </p>
      )}
      <div className="video-bar">
        <button className="btn small quiet" onClick={() => window.dispatchEvent(new CustomEvent('stillpage:timestamp'))} title="Put the current time in your note (Alt T)">
          <Icon name="timer" size={14} /> Timestamp to note
        </button>
        {ids.length > 1 && (
          <span className="video-nav">
            <button className="icon-btn" onClick={() => step(-1)} disabled={index <= 0} title="Previous video" aria-label="Previous video">
              <Icon name="prev" size={14} />
            </button>
            <button className="btn small quiet" onClick={() => setListOpen((o) => !o)} aria-expanded={listOpen} title={listOpen ? 'Hide the list of videos' : 'Show the list of videos'}>
              <Icon name="list" size={14} /> {index >= 0 ? `${index + 1} of ${ids.length}` : `${ids.length} videos`}
            </button>
            <button className="icon-btn" onClick={() => step(1)} disabled={index < 0 || index >= ids.length - 1} title="Next video" aria-label="Next video">
              <Icon name="next" size={14} />
            </button>
          </span>
        )}
        <span className="video-keys">
          <kbd>Alt K</kbd> play or pause · <kbd>Alt J</kbd> <kbd>Alt L</kbd> back or ahead 10 s
        </span>
      </div>
    </div>
  )
}
