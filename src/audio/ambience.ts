// Legacy procedural ambience replaced by the 3-track crossfading audio system in ./musicManager.ts
import { setMusicEnabled } from './musicManager'

export function setAmbience(on: boolean) {
  setMusicEnabled(on)
}
