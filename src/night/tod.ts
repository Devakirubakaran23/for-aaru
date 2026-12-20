// Time of day, shared by the sky, lights, colour grade, fireflies and night flowers.
// uDusk: 0 golden hour -> 1 deep sunset.  uNight: 0 day -> 1 moonlit night.
import * as THREE from 'three'

export const tod = {
  uDusk: new THREE.Uniform(0),
  uNight: new THREE.Uniform(0),
  uBloomT: new THREE.Uniform(0),
}
export const MOON = new THREE.Vector3(0.42, 0.3, -0.86).normalize()
export const reel = { t: 0 }
export const sm = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)))
  return t * t * (3 - 2 * t)
}

export const NIGHT_TINT = new THREE.Vector3(0.16, 0.2, 0.32)

/** the 20 s reel timeline: aerial golden hour -> walk -> sunset -> blue hour -> night -> fireflies write "for you" */
export const DUR = 20
export function todAt(t: number) {
  return { dusk: sm(5.5, 9.5, t) * (1 - sm(10.5, 13.5, t)), night: sm(10, 14, t), bloom: Math.max(0, t - 12.8) }
}

export function getSceneHeight(isCode: boolean) {
  if (!isCode || typeof window === 'undefined') return 860
  return Math.min(860, Math.max(320, window.innerHeight - 314))
}

export const IS_RENDER = typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('render')
