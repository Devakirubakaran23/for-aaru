import { create } from 'zustand'

export interface FlowerHead {
  x: number
  y: number
  z: number
  type: string
  s: number
}

export type ViewMode = 'garden' | 'reel' | 'code'

const q = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : new URLSearchParams()
const initialMode: ViewMode = q.has('code') ? 'code' : q.has('reel') ? 'reel' : 'garden'

interface ValleyState {
  started: boolean
  scrolled: number
  sound: boolean
  mode: ViewMode
  swingLocked: boolean
  eyesOpen: boolean
  portraitOpen: boolean
  set: (p: Partial<ValleyState>) => void
}

// tiny shared state for UI <-> 3D. Per-frame values live in refs/uniforms, never here.
export const useValley = create<ValleyState>((set) => ({
  started: false,
  scrolled: 0,
  sound: true,
  mode: initialMode,
  swingLocked: false,
  eyesOpen: false,
  portraitOpen: false,
  set: (p) => set(p),
}))

// per-frame shared values (no React re-renders)
export const live = {
  time: 0,
  pointer: { x: 0, y: -100, z: 0, active: 0 },
  flowerHeads: [] as FlowerHead[],
  headSets: {} as Record<string, FlowerHead[]>,
  move: { x: 0, y: 0 }, // right joystick: x strafe (-1..1), y forward/back (-1..1)
  look: { x: 0, y: 0 }, // left joystick: x yaw (-1..1), y pitch (-1..1)
  fpActive: false,      // switches true once player uses joysticks, WASD, or completes intro
  eyesOpen: false,      // true while fullscreen colored ASCII eyes overlay is open
  portraitOpen: false,  // true while fullscreen colored ASCII portrait overlay is open
}

export function setHeads(key: string, list: FlowerHead[]) {
  live.headSets[key] = list
  live.flowerHeads = Object.values(live.headSets).flat()
}
