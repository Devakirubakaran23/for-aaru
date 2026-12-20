import { useEffect } from 'react'
import { useValley } from '../store'
import {
  initMusicSystem,
  setActiveTrack,
  setMusicEnabled,
  unlockAndPlay,
  isMusicUnlocked,
} from '../audio/musicManager'
import TouchControls from './TouchControls'
import AsciiEyesOverlay from './AsciiEyesOverlay'
import AsciiPortraitOverlay from './AsciiPortraitOverlay'

const Icon = {
  soundOn: <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4z" /><path d="M16 8.5a5 5 0 0 1 0 7M18.5 6a8.5 8.5 0 0 1 0 12" fill="none" /></svg>,
  soundOff: <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4z" /><path d="M17 9.5l5 5M22 9.5l-5 5" fill="none" /></svg>,
  full: <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" fill="none" /></svg>,
}

export default function Overlay() {
  const { started, scrolled, sound, swingLocked, eyesOpen, portraitOpen, set } = useValley()
  const overlayOpen = eyesOpen || portraitOpen
  const desiredTrack = eyesOpen ? 'left' : portraitOpen ? 'right' : 'garden'

  useEffect(() => {
    initMusicSystem(desiredTrack, sound)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    setActiveTrack(desiredTrack)
  }, [desiredTrack])

  useEffect(() => {
    setMusicEnabled(sound)
  }, [sound])

  const toggleSound = () => {
    if (sound && !isMusicUnlocked()) {
      unlockAndPlay()
      return
    }
    const next = !sound
    setMusicEnabled(next)
    set({ sound: next })
  }
  const toggleFull = () => {
    try {
      const p = document.fullscreenElement ? document.exitFullscreen?.() : document.documentElement.requestFullscreen?.()
      p?.catch?.(() => {})
    } catch { /* ignore in restricted iframes */ }
  }

  return (
    <div className="ui">
      <header className="bar">
        <span className="brand">For Aaru<small>The prettiest flower in the world</small></span>
        <nav>
          <button
            className="pill"
            data-sound-toggle="true"
            onClick={toggleSound}
            aria-pressed={sound}
            title={sound ? 'Mute music' : 'Unmute music'}
          >
            {sound ? Icon.soundOn : Icon.soundOff}<span>{sound ? 'Sound on' : 'Sound off'}</span>
          </button>
          <button className="pill icon" onClick={toggleFull} aria-label="Fullscreen" title="Fullscreen">{Icon.full}</button>
        </nav>
      </header>

      <div className={`scroll-hint ${started && scrolled < 0.02 && !swingLocked ? 'on' : ''}`}>
        <span>Use joysticks or WASD to walk</span>
      </div>

      <div className={`swing-cards ${swingLocked && !overlayOpen ? 'on' : ''}`} aria-hidden={!swingLocked || overlayOpen}>
        <button
          type="button"
          className="swing-card left interactive"
          onClick={() => swingLocked && set({ eyesOpen: true })}
          tabIndex={swingLocked && !overlayOpen ? 0 : -1}
          aria-label="Open eyes view"
        >
          <p>The moon holds the second most mesmerizing glow in the universe... want to know what’s first?</p>
        </button>
        <button
          type="button"
          className="swing-card right interactive"
          onClick={() => swingLocked && set({ portraitOpen: true })}
          tabIndex={swingLocked && !overlayOpen ? 0 : -1}
          aria-label="Open portrait view"
        >
          <p>Black holes have the second strongest gravitational pull in the universe... want to know what’s first?</p>
        </button>
      </div>

      <div className="journey" aria-hidden="true"><span style={{ transform: `scaleY(${scrolled})` }} /></div>

      {!overlayOpen && !swingLocked && <TouchControls />}
      <AsciiEyesOverlay />
      <AsciiPortraitOverlay />
    </div>
  )
}
