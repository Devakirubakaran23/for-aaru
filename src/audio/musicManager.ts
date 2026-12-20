export type TrackId = 'garden' | 'left' | 'right'

interface TrackConfig {
  url: string
  startTime: number
}

const TRACK_CONFIGS: Record<TrackId, TrackConfig> = {
  garden: { url: '/assets/aistudio/garden-theme_60baec59.m4a', startTime: 0.0 },
  left: { url: '/assets/aistudio/left-eyes-music_5c119c4e.mp3', startTime: 0.0 },
  right: { url: '/assets/aistudio/right-portrait-music_db0113c8.m4a', startTime: 10.0 },
}

const TARGET_VOLUME = 0.60
const VIEW_CROSSFADE_MS = 900
const LOOP_CROSSFADE_MS = 2000

interface Deck {
  index: 0 | 1
  audio: HTMLAudioElement
  gain: GainNode | null
  volume: number
  startVol: number
  target: number
  fadeElapsed: number
  fadeDuration: number
  handoverTriggered: boolean
  loopFadingOut: boolean
  resetOnStop: boolean
  pendingSeek: number | null
}

interface TrackChannel {
  id: TrackId
  startTime: number
  decks: [Deck, Deck]
  activeDeck: 0 | 1
}

let audioCtx: AudioContext | null = null
let useWebAudio = true
let channels: Record<TrackId, TrackChannel> | null = null
let activeTrack: TrackId = 'garden'
let soundEnabled = true
let unlocked = false
let rafId: number | null = null
let lastFrameTime = 0
let unlockListenersAttached = false

function applySeek(deck: Deck, targetTime: number): void {
  if (deck.audio.readyState >= 1) {
    try {
      deck.audio.currentTime = targetTime
      deck.pendingSeek = null
    } catch {
      deck.pendingSeek = targetTime
    }
  } else {
    deck.pendingSeek = targetTime
  }
}

function ensureStartOffset(deck: Deck, startTime: number, forceReset = false): void {
  if (forceReset) {
    if (deck.audio.readyState >= 1) {
      if (Math.abs(deck.audio.currentTime - startTime) > 0.05) {
        applySeek(deck, startTime)
      } else {
        deck.pendingSeek = null
      }
    } else {
      deck.pendingSeek = startTime > 0 ? startTime : null
    }
    return
  }
  if (startTime <= 0) return
  if (deck.audio.readyState >= 1) {
    if (deck.audio.currentTime < startTime - 0.15) {
      applySeek(deck, startTime)
    }
  } else {
    deck.pendingSeek = startTime
  }
}

function createDeck(id: TrackId, index: 0 | 1, startTime: number): Deck {
  const audio = new Audio(TRACK_CONFIGS[id].url)
  // Native loop cannot overlap itself; dual-deck alternating crossfades handle looping seamlessly
  audio.loop = false
  audio.preload = 'auto'
  audio.setAttribute('playsinline', '')
  audio.volume = 0

  const deck: Deck = {
    index,
    audio,
    gain: null,
    volume: 0,
    startVol: 0,
    target: 0,
    fadeElapsed: 0,
    fadeDuration: VIEW_CROSSFADE_MS,
    handoverTriggered: false,
    loopFadingOut: false,
    resetOnStop: false,
    pendingSeek: startTime > 0 ? startTime : null,
  }

  const flushPendingSeek = () => {
    if (deck.pendingSeek !== null && audio.readyState >= 1) {
      const target = deck.pendingSeek
      try {
        audio.currentTime = target
        deck.pendingSeek = null
      } catch {
        // Retry on next readiness event
      }
    }
  }

  audio.addEventListener('loadedmetadata', flushPendingSeek)
  audio.addEventListener('canplay', flushPendingSeek)
  audio.addEventListener('seeked', () => {
    if (deck.target > 0) startTick()
  })

  // Fallback if a backgrounded tab throttles rAF right past duration - 2.0
  audio.addEventListener('ended', () => {
    if (!channels) return
    const ch = channels[id]
    if (
      soundEnabled &&
      activeTrack === id &&
      ch.activeDeck === deck.index &&
      !deck.handoverTriggered
    ) {
      triggerLoopHandover(ch, LOOP_CROSSFADE_MS)
    } else {
      applyGain(deck, 0)
      deck.target = 0
      deck.handoverTriggered = false
      deck.loopFadingOut = false
      deck.resetOnStop = false
      ensureStartOffset(deck, ch.startTime, true)
    }
  })

  return deck
}

function createChannel(id: TrackId): TrackChannel {
  const { startTime } = TRACK_CONFIGS[id]
  return {
    id,
    startTime,
    decks: [createDeck(id, 0, startTime), createDeck(id, 1, startTime)],
    activeDeck: 0,
  }
}

function ensureChannels(): Record<TrackId, TrackChannel> {
  if (channels) return channels
  channels = {
    garden: createChannel('garden'),
    left: createChannel('left'),
    right: createChannel('right'),
  }
  return channels
}

function ensureAudioGraph(): void {
  const map = ensureChannels()
  if (!useWebAudio) return
  if (!audioCtx) {
    const Ctor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
    if (!Ctor) {
      useWebAudio = false
      return
    }
    try {
      audioCtx = new Ctor()
      ;(Object.keys(map) as TrackId[]).forEach((id) => {
        const ch = map[id]
        ch.decks.forEach((deck) => {
          const source = audioCtx!.createMediaElementSource(deck.audio)
          const gain = audioCtx!.createGain()
          gain.gain.value = 0
          source.connect(gain)
          gain.connect(audioCtx!.destination)
          deck.gain = gain
          // Keep element volume at 1 so GainNode controls level (works on iOS Safari too)
          deck.audio.volume = 1
        })
      })
    } catch {
      useWebAudio = false
    }
  }
}

function applyGain(deck: Deck, vol: number): void {
  const clamped = Math.max(0, Math.min(1, vol))
  deck.volume = clamped
  if (deck.gain && audioCtx) {
    deck.gain.gain.setValueAtTime(clamped, audioCtx.currentTime)
  } else {
    deck.audio.volume = clamped
  }
}

function beginFade(
  deck: Deck,
  target: number,
  durationMs: number,
  useExactDuration = false
): void {
  if (!useExactDuration && Math.abs(deck.target - target) < 0.0005) return
  deck.startVol = deck.volume
  deck.target = target
  deck.fadeElapsed = 0
  if (useExactDuration) {
    deck.fadeDuration = Math.max(200, durationMs)
  } else {
    const dist = Math.abs(target - deck.startVol)
    deck.fadeDuration = dist > 0.001 ? Math.max(120, durationMs * (dist / TARGET_VOLUME)) : 120
  }
}

function isDeckAudible(deck: Deck): boolean {
  if (deck.audio.paused) return false
  if (audioCtx && audioCtx.state !== 'running') return false
  if (deck.pendingSeek !== null || deck.audio.seeking) return false
  return true
}

function tryPlayDeck(deck: Deck, startTime: number, forceSeek = false): void {
  if (deck.target <= 0) return
  ensureStartOffset(deck, startTime, forceSeek)

  if (audioCtx && audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {})
  }
  if (!deck.audio.paused) {
    if (!audioCtx || audioCtx.state === 'running') {
      unlocked = true
      removeUnlockListeners()
    }
    startTick()
    return
  }

  const playPromise = deck.audio.play()
  if (playPromise && typeof playPromise.then === 'function') {
    playPromise
      .then(() => {
        if (deck.target <= 0.0005) {
          deck.audio.pause()
          applyGain(deck, 0)
          if (deck.resetOnStop) {
            ensureStartOffset(deck, startTime, true)
            deck.resetOnStop = false
          }
          return
        }
        // Double-check offset after play starts so skipped intros are never heard
        if (startTime > 0 && deck.pendingSeek !== null && deck.audio.readyState >= 1) {
          applySeek(deck, deck.pendingSeek)
        } else if (startTime > 0 && deck.audio.currentTime < startTime - 0.15) {
          applySeek(deck, startTime)
        }
        if (!audioCtx || audioCtx.state === 'running') {
          unlocked = true
          removeUnlockListeners()
        }
        startTick()
      })
      .catch(() => {
        attachUnlockListeners()
      })
  }
}

function triggerLoopHandover(ch: TrackChannel, overlapMs: number): void {
  const outgoing = ch.decks[ch.activeDeck]
  const incomingIdx: 0 | 1 = ch.activeDeck === 0 ? 1 : 0
  const incoming = ch.decks[incomingIdx]

  // Fade out ending deck over the remaining overlap, then pause & cue back to startTime
  outgoing.handoverTriggered = true
  outgoing.loopFadingOut = true
  outgoing.resetOnStop = true
  beginFade(outgoing, 0, overlapMs, true)

  // Simultaneously start alternate deck from startTime and fade in over the exact same duration
  ch.activeDeck = incomingIdx
  incoming.handoverTriggered = false
  incoming.loopFadingOut = false
  incoming.resetOnStop = false
  applyGain(incoming, 0)
  incoming.startVol = 0
  incoming.target = TARGET_VOLUME
  incoming.fadeElapsed = 0
  incoming.fadeDuration = Math.max(200, overlapMs)

  tryPlayDeck(incoming, ch.startTime, true)
  startTick()
}

function startTick(): void {
  if (rafId !== null) return
  lastFrameTime = performance.now()

  const tick = (now: number) => {
    const dt = Math.min(64, Math.max(0, now - lastFrameTime))
    lastFrameTime = now
    const map = channels
    if (!map) {
      rafId = null
      return
    }

    let keepRunning = false

    ;(Object.keys(map) as TrackId[]).forEach((id) => {
      const ch = map[id]

      // Monitor active deck playback time to trigger seamless 2-second loop overlap
      const current = ch.decks[ch.activeDeck]
      if (
        soundEnabled &&
        activeTrack === id &&
        !current.handoverTriggered &&
        current.target > 0 &&
        isDeckAudible(current)
      ) {
        const dur = current.audio.duration
        if (Number.isFinite(dur) && dur > ch.startTime + 0.5) {
          const playableSpan = Math.max(0.5, dur - ch.startTime)
          const overlapSec = Math.min(LOOP_CROSSFADE_MS / 1000, playableSpan * 0.45)
          const remaining = dur - current.audio.currentTime
          if (remaining <= overlapSec && remaining > 0) {
            triggerLoopHandover(ch, Math.max(250, Math.min(LOOP_CROSSFADE_MS, remaining * 1000)))
          }
        }
        keepRunning = true
      }

      // Advance fades on BOTH Deck A and Deck B
      ch.decks.forEach((deck) => {
        if (deck.target > 0 && !isDeckAudible(deck)) {
          // Hold fade at 0 until audio is actually playing, resumed, and past initial seek
          return
        }

        if (deck.fadeElapsed < deck.fadeDuration) {
          deck.fadeElapsed = Math.min(deck.fadeDuration, deck.fadeElapsed + dt)
          const t = deck.fadeDuration > 0 ? deck.fadeElapsed / deck.fadeDuration : 1
          // Equal-power cosine/sine curve (cos^2 + sin^2 = 1) for seamless overlapping crossfades
          const nextVol =
            deck.target > deck.startVol
              ? deck.startVol + (deck.target - deck.startVol) * Math.sin(t * Math.PI * 0.5)
              : deck.startVol * Math.cos(t * Math.PI * 0.5)
          applyGain(deck, nextVol)
          if (deck.fadeElapsed < deck.fadeDuration) {
            keepRunning = true
          }
        }

        if (deck.fadeElapsed >= deck.fadeDuration) {
          applyGain(deck, deck.target)
          if (deck.target <= 0.0005 && !deck.audio.paused) {
            deck.audio.pause()
            deck.handoverTriggered = false
            deck.loopFadingOut = false
            if (deck.resetOnStop) {
              ensureStartOffset(deck, ch.startTime, true)
              deck.resetOnStop = false
            }
          }
        }

        if (deck.target > 0 && !deck.audio.paused) {
          keepRunning = true
        }
      })
    })

    if (keepRunning) {
      rafId = requestAnimationFrame(tick)
    } else {
      rafId = null
    }
  }

  rafId = requestAnimationFrame(tick)
}

function syncTargets(durationMs = VIEW_CROSSFADE_MS, restartIncoming = false): void {
  const map = ensureChannels()
  ensureAudioGraph()

  ;(Object.keys(map) as TrackId[]).forEach((id) => {
    const ch = map[id]
    const isOutgoingTrack = id !== activeTrack
    const isSelected = soundEnabled && !isOutgoingTrack

    if (isSelected && restartIncoming) {
      const current = ch.decks[ch.activeDeck]
      const other = ch.decks[ch.activeDeck === 0 ? 1 : 0]

      if (!current.audio.paused && current.volume > 0.01 && other.audio.paused) {
        // Crossfade out the still-audible prior pass & reset it while starting fresh on the alternate deck
        current.handoverTriggered = true
        current.loopFadingOut = false
        current.resetOnStop = true
        beginFade(current, 0, durationMs)

        ch.activeDeck = other.index
        other.handoverTriggered = false
        other.loopFadingOut = false
        other.resetOnStop = false
        applyGain(other, 0)
        other.startVol = 0
        other.target = TARGET_VOLUME
        other.fadeElapsed = 0
        other.fadeDuration = durationMs
        tryPlayDeck(other, ch.startTime, true)
      } else {
        // Already silent/paused — reset directly to startTime and fade in cleanly
        other.resetOnStop = true
        if (!other.audio.paused || other.target > 0) {
          beginFade(other, 0, durationMs)
        } else {
          applyGain(other, 0)
          other.target = 0
          other.fadeElapsed = other.fadeDuration
          ensureStartOffset(other, ch.startTime, true)
          other.resetOnStop = false
        }

        current.handoverTriggered = false
        current.loopFadingOut = false
        current.resetOnStop = false
        applyGain(current, 0)
        current.startVol = 0
        current.target = TARGET_VOLUME
        current.fadeElapsed = 0
        current.fadeDuration = durationMs
        tryPlayDeck(current, ch.startTime, true)
      }
      return
    }

    ch.decks.forEach((deck) => {
      const isActiveDeck = deck.index === ch.activeDeck
      if (isSelected && isActiveDeck) {
        deck.loopFadingOut = false
        deck.resetOnStop = false
        beginFade(deck, TARGET_VOLUME, durationMs)
        tryPlayDeck(deck, ch.startTime, false)
      } else {
        // On outgoing tracks, fade out, pause & reset BOTH Deck A and Deck B back to startTime.
        // On the active track's alternate deck, also reset to startTime after its fade completes.
        if (isOutgoingTrack || !isActiveDeck) {
          deck.resetOnStop = true
        }
        if (deck.target > 0 || !deck.audio.paused) {
          beginFade(deck, 0, durationMs)
        } else {
          applyGain(deck, 0)
          deck.target = 0
          deck.fadeElapsed = deck.fadeDuration
          if (isOutgoingTrack || !isActiveDeck) {
            ensureStartOffset(deck, ch.startTime, true)
            deck.resetOnStop = false
          }
        }
      }
    })
  })

  startTick()
}

function handleFirstGesture(e: Event): void {
  // Let the mute toggle button's own click handler decide when clicked directly
  const target = e.target as HTMLElement | null
  if (target && target.closest?.('[data-sound-toggle]')) return
  if (!soundEnabled) return
  unlockAndPlay()
}

function attachUnlockListeners(): void {
  if (unlockListenersAttached || typeof window === 'undefined') return
  unlockListenersAttached = true
  window.addEventListener('pointerdown', handleFirstGesture, true)
  window.addEventListener('touchstart', handleFirstGesture, true)
  window.addEventListener('keydown', handleFirstGesture, true)
  window.addEventListener('click', handleFirstGesture, true)
}

function removeUnlockListeners(): void {
  if (!unlockListenersAttached || typeof window === 'undefined') return
  unlockListenersAttached = false
  window.removeEventListener('pointerdown', handleFirstGesture, true)
  window.removeEventListener('touchstart', handleFirstGesture, true)
  window.removeEventListener('keydown', handleFirstGesture, true)
  window.removeEventListener('click', handleFirstGesture, true)
}

/** Called on mount to initialize all 3 dual-deck tracks and attempt smooth start. */
export function initMusicSystem(track: TrackId, enabled: boolean): void {
  activeTrack = track
  soundEnabled = enabled
  ensureChannels()
  if (enabled) {
    attachUnlockListeners()
    syncTargets(VIEW_CROSSFADE_MS)
  }
}

/** Crossfade smoothly to the track matching the active view ('garden' | 'left' | 'right'), always restarting fresh from startTime. */
export function setActiveTrack(track: TrackId): void {
  if (activeTrack === track && channels) return
  activeTrack = track
  syncTargets(VIEW_CROSSFADE_MS, true)
}

/** Globally mute or unmute all decks across all three tracks with a smooth volume ramp. */
export function setMusicEnabled(enabled: boolean): void {
  soundEnabled = enabled
  if (enabled) {
    ensureAudioGraph()
    if (audioCtx && audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {})
    }
  }
  syncTargets(VIEW_CROSSFADE_MS)
}

/** Attempt to resume AudioContext and start the active track's current deck after a user gesture. */
export function unlockAndPlay(): void {
  if (!soundEnabled) return
  ensureAudioGraph()
  const map = ensureChannels()
  const ch = map[activeTrack]
  const deck = ch.decks[ch.activeDeck]
  const wasLocked = !unlocked

  if (audioCtx && audioCtx.state === 'suspended') {
    audioCtx
      .resume()
      .then(() => {
        if (!soundEnabled || activeTrack !== ch.id) return
        if (!deck.audio.paused) {
          unlocked = true
          removeUnlockListeners()
        }
        startTick()
      })
      .catch(() => {})
  }

  if (wasLocked || deck.audio.paused || deck.volume < TARGET_VOLUME) {
    if (deck.audio.paused || wasLocked) {
      applyGain(deck, 0)
      deck.startVol = 0
      deck.target = TARGET_VOLUME
      deck.fadeElapsed = 0
      deck.fadeDuration = VIEW_CROSSFADE_MS
    } else {
      beginFade(deck, TARGET_VOLUME, VIEW_CROSSFADE_MS)
    }
    tryPlayDeck(deck, ch.startTime, false)
    startTick()
  }
}

/** Returns true if audio playback has successfully started after browser autoplay policy checks. */
export function isMusicUnlocked(): boolean {
  if (!channels) return false
  if (audioCtx && audioCtx.state !== 'running') return false
  return unlocked
}

/** Cleanly pause and reset all decks across all tracks (for unmount teardown). */
export function disposeMusicSystem(): void {
  removeUnlockListeners()
  if (rafId !== null) {
    cancelAnimationFrame(rafId)
    rafId = null
  }
  if (channels) {
    ;(Object.keys(channels) as TrackId[]).forEach((id) => {
      const ch = channels![id]
      ch.decks.forEach((deck) => {
        deck.audio.pause()
        applyGain(deck, 0)
        deck.target = 0
        deck.handoverTriggered = false
        deck.loopFadingOut = false
        deck.resetOnStop = false
        deck.fadeElapsed = deck.fadeDuration
        ensureStartOffset(deck, ch.startTime, true)
      })
    })
  }
}
