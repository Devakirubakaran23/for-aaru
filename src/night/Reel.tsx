import { useEffect, useMemo } from 'react'
import { useFrame, useThree } from '@react-three/fiber'
import * as THREE from 'three'
import { PATH, heightAt } from '../world/terrain'
import { SUN, SUN_INITIAL, FOG, FOG_INITIAL_COLOR } from '../world/Landscape'
import { tod, todAt, reel, sm, MOON, DUR, IS_RENDER } from './tod'
import { updateEditor } from './CodeEditor'
import { useValley, type ViewMode } from '../store'
import '@fontsource/cormorant-garamond/500-italic.css'
import '@fontsource/cormorant-garamond/600.css'
import '@fontsource/manrope/500.css'
import '@fontsource/manrope/600.css'
import '@fontsource/great-vibes/400.css'

const SUN_SET = new THREE.Vector3(-0.56, -0.05, -0.83).normalize()
const FOG_DUSK = new THREE.Color('#e0957f'), FOG_NIGHT = new THREE.Color('#7a7f96')
export { DUR }

export function applyTime(t: number, scene?: THREE.Scene) {
  const { dusk, night, bloom } = todAt(t)
  tod.uDusk.value = dusk; tod.uNight.value = night; tod.uBloomT.value = bloom
  SUN.copy(SUN_INITIAL).lerp(SUN_SET, sm(4, 11, t)).lerp(MOON, night).normalize()
  FOG.color.copy(FOG_INITIAL_COLOR).lerp(FOG_DUSK, dusk).lerp(FOG_NIGHT, night)
  if (scene?.fog) scene.fog.color.copy(FOG.color)
}

const P0 = 0.19, P1 = 0.282, STOP = 16.5
const _a = new THREE.Vector3(), _b = new THREE.Vector3()
const ease = (x: number) => x * x * (3 - 2 * x)

export function walkPose(t: number, pos: THREE.Vector3, look: THREE.Vector3, fwd = new THREE.Vector3()) {
  const u = Math.min(t / STOP, 1)
  const p = P0 + (P1 - P0) * (u * (2 - u))
  const a = PATH.getPointAt(p, _a)
  const dir = PATH.getPointAt(Math.min(p + 0.03, 1), _b).sub(a).setY(0).normalize()
  const yaw = -0.12 + 0.3 * sm(10.5, 16, t)
  fwd.set(dir.x * Math.cos(yaw) - dir.z * Math.sin(yaw), 0, dir.x * Math.sin(yaw) + dir.z * Math.cos(yaw))
  const eye = heightAt(a.x, a.z) + 0.85 + Math.sin(t * 0.8) * 0.02
  const tilt = -0.3 + 0.75 * sm(14, 17.5, t)
  pos.set(a.x, eye, a.z)
  look.set(a.x + fwd.x * 6, eye + tilt, a.z + fwd.z * 6)
  return fwd
}

interface ArcDef {
  t0: number
  t1: number
  amp: number
  at: number
  C?: THREE.Vector3
  r0?: THREE.Vector3
}

export const ARCS: ArcDef[] = [
  { t0: 4.4, t1: 9.8, amp: 0.85, at: 7.1 },
  { t0: 10.4, t1: 15.2, amp: -0.9, at: 12.8 },
]
const ARC_R = 3.0
export function arcCentre(arc: ArcDef, out = new THREE.Vector3()) {
  const p = new THREE.Vector3(), l = new THREE.Vector3(), f = walkPose(arc.at, p, l)
  return out.copy(p).addScaledVector(f, ARC_R).setY(heightAt(p.x + f.x * ARC_R, p.z + f.z * ARC_R))
}

const _c = new THREE.Vector3()
export function camPose(t: number, pos: THREE.Vector3, look: THREE.Vector3, fwd = new THREE.Vector3()) {
  walkPose(t, pos, look, fwd)
  const a = _a.copy(pos)
  for (const arc of ARCS) {
    const w = ease(sm(arc.t0, arc.t0 + 2.2, t) * (1 - sm(arc.t1 - 2.2, arc.t1, t)))
    if (w <= 0) continue
    if (!arc.C) {
      arc.C = arcCentre(arc)
      const p0 = new THREE.Vector3(), l0 = new THREE.Vector3(); walkPose(arc.at, p0, l0)
      arc.r0 = p0.sub(arc.C).setY(0)
    }
    const ang = arc.amp * (2 * (t - arc.t0) / (arc.t1 - arc.t0) - 1)
    const c = Math.cos(ang), s = Math.sin(ang), r = arc.r0!
    const ox = arc.C.x + r.x * c - r.z * s, oz = arc.C.z + r.x * s + r.z * c
    pos.set(pos.x + (ox - pos.x) * w, pos.y + 0.12 * w, pos.z + (oz - pos.z) * w)
    look.lerp(_c.set(arc.C.x, arc.C.y + 0.55, arc.C.z), w)
  }
  const e = ease(sm(0, 4.6, t))
  if (e < 1) {
    const k = 1 - e, th = 1.35 * k * k
    const bx = -fwd.x * 30 * k, bz = -fwd.z * 30 * k, c = Math.cos(th), s = Math.sin(th)
    pos.set(a.x + bx * c - bz * s, pos.y + 19 * k * (2 - k) * 0.5 + 9.5 * k * k, a.z + bx * s + bz * c)
    const hl = _b.set(a.x + fwd.x * 70, a.y - 9, a.z + fwd.z * 70)
    look.lerpVectors(hl, look, ease(e))
  }
  return fwd
}

declare global {
  interface Window {
    setTime?: (t: number) => void
    __moon?: THREE.Vector3
    __cam?: THREE.Camera
    reelReady?: boolean
    __heartsReady?: boolean
  }
}

export function ReelDriver({ isCode }: { isCode: boolean }) {
  const { advance, scene, camera } = useThree()
  useEffect(() => {
    const fw = camPose(DUR, new THREE.Vector3(), new THREE.Vector3())
    const yaw = 0.2
    const fx = fw.x * Math.cos(yaw) - fw.z * Math.sin(yaw), fz = fw.x * Math.sin(yaw) + fw.z * Math.cos(yaw)
    window.setTime = (t: number) => {
      const el = 0.05 + (isCode ? 0.3 : 0.44) * sm(10, 17, t)
      MOON.set(fx * Math.cos(el), Math.sin(el), fz * Math.cos(el)).normalize()
      reel.t = t; applyTime(t, scene); advance(t)
    }
    window.__moon = MOON; window.__cam = camera
    window.reelReady = true
    let raf = 0
    if (!IS_RENDER) {
      const start = performance.now()
      const loop = () => {
        window.setTime?.(((performance.now() - start) / 1000) % DUR)
        raf = requestAnimationFrame(loop)
      }
      raf = requestAnimationFrame(loop)
    }
    return () => {
      cancelAnimationFrame(raf)
      delete window.setTime
    }
  }, [advance, scene, camera, isCode])
  return null
}

export function ReelCamera() {
  const { camera } = useThree()
  const v = useMemo(() => ({ p: new THREE.Vector3(), l: new THREE.Vector3() }), [])
  useFrame(() => {
    camPose(reel.t, v.p, v.l)
    camera.position.copy(v.p)
    camera.lookAt(v.l)
  })
  return null
}

export function ReelOverlay({ isCode, sceneH }: { isCode: boolean; sceneH: number }) {
  const set = useValley((s) => s.set)
  const sh = '0 2px 22px rgba(60,20,0,.45), 0 1px 3px rgba(0,0,0,.25)'
  const switchMode = (mode: ViewMode) => set({ mode })

  return (
    <div id="reel-ov" style={{ position: 'fixed', left: 0, right: 0, top: 0, height: isCode ? sceneH : '100%', overflow: 'hidden', pointerEvents: 'none', color: '#fff', textAlign: 'center' }}>
      {!IS_RENDER && (
        <div className="reel-nav">
          <button className="reel-pill" onClick={() => switchMode(isCode ? 'reel' : 'code')}>
            {isCode ? 'Hide Code' : 'Show Code'}
          </button>
          <button className="reel-pill" onClick={() => switchMode('garden')}>
            Explore Garden
          </button>
        </div>
      )}
      <div id="r-clock" style={{ position: 'absolute', top: 'clamp(28px, 6%, 60px)', left: 0, right: 0, font: '600 15px Manrope', letterSpacing: 5, opacity: 0, textShadow: '0 1px 8px rgba(0,0,0,.4)' }} />
      <div id="r-shade" style={{ position: 'absolute', top: 0, left: 0, right: 0, height: 520, background: 'linear-gradient(rgba(45,18,4,.42), rgba(45,18,4,.18) 55%, transparent)', opacity: 0 }} />
      <div id="r-title" style={{ position: 'absolute', top: 'clamp(64px, 14%, 150px)', left: 40, right: 40, textShadow: sh, opacity: 0 }}>
        <div style={{ font: '600 15px Manrope', letterSpacing: 6, opacity: 0.9, marginBottom: 14 }}>POV</div>
        <div style={{ font: '600 clamp(32px, 5vw, 50px)/1.02 "Cormorant Garamond"' }}>she loves flowers…</div>
        <div style={{ font: 'italic 500 clamp(22px, 3vw, 31px)/1.15 "Cormorant Garamond"', marginTop: 12 }}>so I coded her a garden<br />that never wilts</div>
      </div>
      <div id="r-wm" style={{ position: 'absolute', bottom: isCode ? 18 : 'clamp(24px, 16%, 300px)', left: 0, right: 0, font: '600 16px Manrope', letterSpacing: 1.5, color: 'rgba(255,255,255,.62)', textShadow: '0 1px 6px rgba(0,0,0,.35)' }}>Bloom Valley</div>
    </div>
  )
}

export function updateOverlay(t: number) {
  const $ = (id: string) => document.getElementById(id)
  updateEditor(t)
  const clock = $('r-clock'), title = $('r-title'), shade = $('r-shade')
  if (!clock || !title || !shade) return
  const mins = 17 * 60 + 40 + Math.round(sm(0, DUR, t) * 230)
  clock.textContent = `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}  ${t < 10 ? '☀' : '☾'}`
  clock.style.opacity = String(sm(5, 6, t) * 0.85 * (1 - sm(15.5, 16.5, t)))
  title.style.opacity = shade.style.opacity = String(sm(0.05, 0.45, t) * (1 - sm(5.2, 6.0, t)))
}
