import { useEffect, useMemo, useRef } from 'react'
import { useFrame, useThree } from '@react-three/fiber'
import * as THREE from 'three'
import gsap from 'gsap'
import { PATH, heightAt } from '../world/terrain'
import { SAKURA_COLLIDER, SAKURA_SWING_COLLIDER, SAKURA_SWING_FRAME } from '../world/SakuraTree'
import { useValley, live } from '../store'
import { windUniforms } from '../shaders/wind'

const damp = THREE.MathUtils.damp

/** Human eye-level first-person walking constants */
const EYE_HEIGHT = 1.62
const MAX_WALK_SPEED = 1.3
const YAW_SPEED = 0.64
const PITCH_SPEED = 0.45
const PITCH_LIMIT = THREE.MathUtils.degToRad(70)
const DRAG_YAW_SENS = 0.0018
const DRAG_PITCH_SENS = 0.0015

/** Soft walkable garden boundaries keeping player inside the lush flower valley */
const BOUNDS = { minX: -52, maxX: 52, minZ: -96, maxZ: 48, cushion: 5.0 }

/** Proximity camera-lock parameters for the cinematic sakura-and-swing framing */
const SWING_LOCK_RADIUS = 9.6
const SWING_LOCK_DURATION = 1.35

export default function CameraDirector() {
  const { camera, gl } = useThree()
  const s = useMemo(() => ({
    // Intro & path state
    p: 0, pT: 0, intro: 0,
    // First-person free-walk state
    fpReady: false,
    fpX: 0, fpY: 1.62, fpZ: 34,
    velX: 0, velZ: 0,
    yaw: 0, pitch: -0.04, yawT: 0, pitchT: -0.04,
    lookVelYaw: 0, lookVelPitch: 0,
    bobPhase: 0, bobAmp: 0,
    // Interaction state
    lastInput: 0,
    drag: null as { id: number; x: number; y: number; yaw: number; pitch: number } | null,
    moved: 0, pointerT: 0,
    keys: new Set<string>(),
    pos: new THREE.Vector3(), look: new THREE.Vector3(),
    // Proximity swing camera-lock state (permanent once triggered for the session)
    swingLocked: false,
    lockT: 0,
    lockStartPos: new THREE.Vector3(),
    lockStartLook: new THREE.Vector3(),
    lockTargetPos: new THREE.Vector3(),
    lockTargetLook: new THREE.Vector3(),
  }), [])

  const tmp = useMemo(() => ({
    a: new THREE.Vector3(),
    b: new THREE.Vector3(),
    ray: new THREE.Raycaster(),
    ndc: new THREE.Vector2(),
    q: new THREE.Vector3(),
  }), [])
  const introTween = useRef<gsap.core.Tween | null>(null)

  /** Seeds the first-person position & orientation smoothly from a given path fraction */
  const seedFromPath = useMemo(() => (pVal: number) => {
    const p = Math.min(Math.max(pVal, 0), 0.995)
    const pt = PATH.getPointAt(p, tmp.a)
    const ahead = PATH.getPointAt(Math.min(p + 0.035, 1), tmp.b)
    const dir = ahead.sub(pt).setY(0).normalize()
    s.fpX = pt.x
    s.fpZ = pt.z
    s.fpY = heightAt(pt.x, pt.z) + EYE_HEIGHT
    s.yaw = s.yawT = Math.atan2(-dir.x, -dir.z)
    s.pitch = s.pitchT = -0.04
    s.lookVelYaw = 0
    s.lookVelPitch = 0
    s.velX = 0
    s.velZ = 0
    s.fpReady = true
  }, [s, tmp])

  /** Computes the exact medium-wide eye-level cinematic framing of the sakura tree, swing, girl & poppies */
  const computeSwingLockPose = useMemo(() => () => {
    const f = SAKURA_SWING_FRAME
    const frontX = Math.sin(f.yaw)
    const frontZ = Math.cos(f.yaw)
    const rightX = Math.cos(f.yaw)
    const rightZ = -Math.sin(f.yaw)
    const aspect = camera instanceof THREE.PerspectiveCamera ? camera.aspect : 1.77
    const dist = aspect < 1.35 ? THREE.MathUtils.clamp(6.9 * (1.35 / Math.max(aspect, 0.72)), 6.9, 8.6) : 6.9
    // Position slightly left of center facing the swing cleanly straight-on; look slightly left so
    // the curved sakura trunk frames the left third while she sits slightly right of center
    const camX = f.pivotX + frontX * dist + rightX * -0.55
    const camZ = f.pivotZ + frontZ * dist + rightZ * -0.55
    const camY = heightAt(camX, camZ) + EYE_HEIGHT
    const lookX = f.pivotX + rightX * -0.95
    const lookZ = f.pivotZ + rightZ * -0.95
    const lookY = f.groundY + 2.28
    s.lockTargetPos.set(camX, camY, camZ)
    s.lockTargetLook.set(lookX, lookY, lookZ)
  }, [camera, s])

  useEffect(() => {
    return () => {
      if (useValley.getState().swingLocked) useValley.getState().set({ swingLocked: false })
    }
  }, [])

  useEffect(() => {
    const q = new URLSearchParams(window.location.search)
    live.fpActive = false
    live.move.x = 0
    live.move.y = 0
    live.look.x = 0
    live.look.y = 0

    if (q.has('p')) {
      s.intro = 1
      s.p = s.pT = Number(q.get('p'))
      seedFromPath(s.p)
      live.fpActive = true
      useValley.getState().set({ started: true })
      return
    }

    const tw = gsap.to(s, {
      intro: 1,
      duration: 6.5,
      ease: 'power2.inOut',
      delay: 0.4,
      onComplete: () => {
        if (!s.fpReady) seedFromPath(s.p)
        live.fpActive = true
        useValley.getState().set({ started: true })
      },
    })
    introTween.current = tw

    return () => {
      tw.kill()
      introTween.current = null
      live.fpActive = false
      live.move.x = 0
      live.move.y = 0
      live.look.x = 0
      live.look.y = 0
    }
  }, [s, seedFromPath])

  useEffect(() => {
    const el = gl.domElement

    const ensureFP = () => {
      if (s.intro < 1) {
        introTween.current?.kill()
        introTween.current = null
        s.intro = 1
        useValley.getState().set({ started: true })
      }
      if (!s.fpReady) seedFromPath(s.p)
      live.fpActive = true
    }

    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      if (live.eyesOpen || live.portraitOpen || s.swingLocked) return
      ensureFP()
      const fwdX = -Math.sin(s.yaw)
      const fwdZ = -Math.cos(s.yaw)
      const push = -e.deltaY * 0.0045
      s.velX += fwdX * push
      s.velZ += fwdZ * push
      s.lastInput = live.time
    }

    const pointerToRay = (e: PointerEvent) => {
      const r = el.getBoundingClientRect()
      tmp.ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1)
      tmp.ray.setFromCamera(tmp.ndc, camera)
      return tmp.ray.ray
    }

    const groundHit = (ray: THREE.Ray) => {
      let prev = 0
      for (let t = 0.5; t < 90; t += t < 10 ? 0.15 : 0.6) {
        ray.at(t, tmp.q)
        if (tmp.q.y < heightAt(tmp.q.x, tmp.q.z) + 0.35) {
          ray.at((t + prev) / 2, tmp.q)
          return tmp.q
        }
        prev = t
      }
      return null
    }

    const onDown = (e: PointerEvent) => {
      if (s.swingLocked || s.drag) return
      s.drag = { id: e.pointerId, x: e.clientX, y: e.clientY, yaw: s.yawT, pitch: s.pitchT }
      s.moved = 0
      el.setPointerCapture?.(e.pointerId)
    }

    const onMove = (e: PointerEvent) => {
      if (s.swingLocked) {
        el.style.cursor = 'default'
        return
      }
      if (s.drag && e.pointerId === s.drag.id) {
        const dx = e.clientX - s.drag.x
        const dy = e.clientY - s.drag.y
        s.moved = Math.max(s.moved, Math.hypot(dx, dy))
        if (s.moved > 3) ensureFP()
        s.yawT = s.drag.yaw - dx * DRAG_YAW_SENS
        s.pitchT = THREE.MathUtils.clamp(s.drag.pitch - dy * DRAG_PITCH_SENS, -PITCH_LIMIT, PITCH_LIMIT)
        s.lookVelYaw = 0
        s.lookVelPitch = 0
        s.lastInput = live.time
        el.style.cursor = 'grabbing'
        return
      }
      if (e.pointerType === 'mouse') {
        const hit = groundHit(pointerToRay(e))
        if (hit) {
          windUniforms.uPointer.value.copy(hit)
          s.pointerT = live.time
        }
        el.style.cursor = 'grab'
      }
    }

    const onUp = (e: PointerEvent) => {
      if (s.drag && e.pointerId !== s.drag.id) return
      s.drag = null
      el.style.cursor = s.swingLocked ? 'default' : 'grab'
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (live.eyesOpen || live.portraitOpen || s.swingLocked) return
      const k = e.key.toLowerCase()
      if (['w', 'a', 's', 'd', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright'].includes(k)) {
        ensureFP()
        s.keys.add(k)
        s.lastInput = live.time
      }
    }

    const onKeyUp = (e: KeyboardEvent) => {
      s.keys.delete(e.key.toLowerCase())
    }

    const onBlur = () => {
      s.keys.clear()
      s.drag = null
    }

    el.style.cursor = 'grab'
    el.addEventListener('wheel', onWheel, { passive: false })
    el.addEventListener('pointerdown', onDown)
    el.addEventListener('pointermove', onMove)
    el.addEventListener('pointerup', onUp)
    el.addEventListener('pointercancel', onUp)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)

    return () => {
      el.removeEventListener('wheel', onWheel)
      el.removeEventListener('pointerdown', onDown)
      el.removeEventListener('pointermove', onMove)
      el.removeEventListener('pointerup', onUp)
      el.removeEventListener('pointercancel', onUp)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onBlur)
    }
  }, [camera, gl, s, tmp, seedFromPath])

  useFrame((_, dtRaw) => {
    const dt = Math.min(dtRaw, 0.05)
    const t = live.time
    windUniforms.uPointerOn.value = damp(windUniforms.uPointerOn.value, t - s.pointerT < 1.5 ? 1 : 0, 3, dt)

    // Hand off immediately if player moves either virtual joystick during intro fly-in
    const hasStickInput =
      Math.abs(live.move.x) > 0.001 ||
      Math.abs(live.move.y) > 0.001 ||
      Math.abs(live.look.x) > 0.001 ||
      Math.abs(live.look.y) > 0.001

    if ((hasStickInput || live.fpActive) && s.intro < 1) {
      introTween.current?.kill()
      introTween.current = null
      s.intro = 1
      useValley.getState().set({ started: true })
    }
    if ((hasStickInput || live.fpActive) && !s.fpReady) {
      seedFromPath(s.p)
      live.fpActive = true
    }

    // ------------------------------------------------------------------ Intro fly-in
    if (!s.fpReady || !live.fpActive) {
      const p = Math.min(s.p, 0.995)
      const a = PATH.getPointAt(p, tmp.a)
      a.y = heightAt(a.x, a.z) + EYE_HEIGHT
      const ahead = PATH.getPointAt(Math.min(p + 0.035, 1), tmp.b)
      const dir = ahead.sub(a).setY(0).normalize()
      const lookPath = tmp.q.set(a.x + dir.x * 6, a.y - 0.24, a.z + dir.z * 6)
      const e = s.intro
      s.pos.set(
        THREE.MathUtils.lerp(a.x + 3, a.x, e),
        THREE.MathUtils.lerp(a.y + 3.8, a.y, e),
        THREE.MathUtils.lerp(a.z + 16, a.z, e)
      )
      s.look.set(
        THREE.MathUtils.lerp(a.x - 1, lookPath.x, e),
        THREE.MathUtils.lerp(a.y - 1.2, lookPath.y, e),
        THREE.MathUtils.lerp(a.z - 14, lookPath.z, e)
      )
      camera.position.copy(s.pos)
      camera.lookAt(s.look)
      return
    }

    // ------------------------------------------------------------------ Proximity Swing Camera Lock (permanent once triggered)
    const swingDist = Math.hypot(s.fpX - SAKURA_SWING_COLLIDER.x, s.fpZ - SAKURA_SWING_COLLIDER.z)

    // Smoothly trigger permanent cinematic framing when walking within proximity of the sakura tree & swing
    if (
      !s.swingLocked &&
      s.intro >= 1 &&
      SAKURA_SWING_FRAME.ready &&
      swingDist < SWING_LOCK_RADIUS
    ) {
      s.swingLocked = true
      s.lockT = 0
      s.lockStartPos.copy(camera.position)
      s.lockStartLook.copy(s.look)
      computeSwingLockPose()
      s.velX = 0
      s.velZ = 0
      s.lookVelYaw = 0
      s.lookVelPitch = 0
      s.bobAmp = 0
      s.drag = null
      s.keys.clear()
      live.move.x = 0
      live.move.y = 0
      live.look.x = 0
      live.look.y = 0
      gl.domElement.style.cursor = 'default'
      useValley.getState().set({ swingLocked: true })
    }

    if (s.swingLocked) {
      computeSwingLockPose()
      s.lockT = Math.min(1, s.lockT + dt / SWING_LOCK_DURATION)
      const e = s.lockT < 0.5 ? 4 * s.lockT * s.lockT * s.lockT : 1 - Math.pow(-2 * s.lockT + 2, 3) / 2
      s.pos.lerpVectors(s.lockStartPos, s.lockTargetPos, e)
      s.look.lerpVectors(s.lockStartLook, s.lockTargetLook, e)
      camera.position.copy(s.pos)
      camera.lookAt(s.look)
      return
    }

    // ------------------------------------------------------------------ First-person look control
    // Slow, cinematic angular velocity with smooth ease-in/ease-out inertia
    const lookMag = Math.hypot(live.look.x, live.look.y)
    let shapedLookX = live.look.x
    let shapedLookY = live.look.y
    if (lookMag > 1e-4) {
      const clampedLook = Math.min(lookMag, 1)
      const curve = Math.pow(clampedLook, 1.4) / lookMag
      shapedLookX *= curve
      shapedLookY *= curve
    }
    const targetYawVel = -shapedLookX * YAW_SPEED
    const targetPitchVel = shapedLookY * PITCH_SPEED
    const lookAccel = lookMag > 0.02 ? 5.2 : 3.8
    s.lookVelYaw = damp(s.lookVelYaw, targetYawVel, lookAccel, dt)
    s.lookVelPitch = damp(s.lookVelPitch, targetPitchVel, lookAccel, dt)
    if (Math.abs(s.lookVelYaw) > 1e-5 || Math.abs(s.lookVelPitch) > 1e-5) {
      s.yawT += s.lookVelYaw * dt
      s.pitchT = THREE.MathUtils.clamp(s.pitchT + s.lookVelPitch * dt, -PITCH_LIMIT, PITCH_LIMIT)
      s.lastInput = t
    }
    s.yaw = damp(s.yaw, s.yawT, 5.0, dt)
    s.pitch = damp(s.pitch, s.pitchT, 5.0, dt)

    // Horizontal camera basis derived from yaw (yaw=0 looks along -Z)
    const fwdX = -Math.sin(s.yaw)
    const fwdZ = -Math.cos(s.yaw)
    const rightX = Math.cos(s.yaw)
    const rightZ = -Math.sin(s.yaw)

    // Combine right virtual walking joystick + optional WASD/Arrow keys
    let moveX = live.move.x
    let moveY = live.move.y
    if (s.keys.has('w') || s.keys.has('arrowup')) moveY += 1
    if (s.keys.has('s') || s.keys.has('arrowdown')) moveY -= 1
    if (s.keys.has('d') || s.keys.has('arrowright')) moveX += 1
    if (s.keys.has('a') || s.keys.has('arrowleft')) moveX -= 1

    const rawMag = Math.hypot(moveX, moveY)
    const clampedMag = Math.min(rawMag, 1)
    if (rawMag > 1e-4) {
      // Gentle analog curve so slight pushes give very slow creeping steps
      const curvedMag = Math.pow(clampedMag, 1.55)
      const scale = curvedMag / rawMag
      moveX *= scale
      moveY *= scale
    }
    if (clampedMag > 0.01) s.lastInput = t

    const targetVx = (fwdX * moveY + rightX * moveX) * MAX_WALK_SPEED
    const targetVz = (fwdZ * moveY + rightZ * moveX) * MAX_WALK_SPEED
    const accel = clampedMag > 0.02 ? 4.8 : 4.2
    s.velX = damp(s.velX, targetVx, accel, dt)
    s.velZ = damp(s.velZ, targetVz, accel, dt)

    let nextX = s.fpX + s.velX * dt
    let nextZ = s.fpZ + s.velZ * dt

    // Soft boundary cushion so player never walks off the garden terrain edge
    const { minX, maxX, minZ, maxZ, cushion } = BOUNDS
    if (nextX < minX + cushion && s.velX < 0) s.velX *= 1 - THREE.MathUtils.clamp((minX + cushion - nextX) / cushion, 0, 1) * dt * 8
    if (nextX > maxX - cushion && s.velX > 0) s.velX *= 1 - THREE.MathUtils.clamp((nextX - (maxX - cushion)) / cushion, 0, 1) * dt * 8
    if (nextZ < minZ + cushion && s.velZ < 0) s.velZ *= 1 - THREE.MathUtils.clamp((minZ + cushion - nextZ) / cushion, 0, 1) * dt * 8
    if (nextZ > maxZ - cushion && s.velZ > 0) s.velZ *= 1 - THREE.MathUtils.clamp((nextZ - (maxZ - cushion)) / cushion, 0, 1) * dt * 8
    nextX = THREE.MathUtils.clamp(nextX, minX, maxX)
    nextZ = THREE.MathUtils.clamp(nextZ, minZ, maxZ)

    // Center sakura trunk & swing collision radii — slide smoothly around both
    for (const col of [SAKURA_COLLIDER, SAKURA_SWING_COLLIDER]) {
      const cdx = nextX - col.x
      const cdz = nextZ - col.z
      const cdist = Math.hypot(cdx, cdz)
      if (cdist < col.radius) {
        const nx = cdist > 1e-4 ? cdx / cdist : 0
        const nz = cdist > 1e-4 ? cdz / cdist : 1
        nextX = col.x + nx * col.radius
        nextZ = col.z + nz * col.radius
        const vn = s.velX * nx + s.velZ * nz
        if (vn < 0) {
          s.velX -= vn * nx
          s.velZ -= vn * nz
        }
      }
    }

    const actualSpeed = Math.hypot(nextX - s.fpX, nextZ - s.fpZ) / Math.max(dt, 1e-4)
    s.fpX = nextX
    s.fpZ = nextZ

    // Smooth human eye-level terrain following (never clips beneath ground)
    const groundY = heightAt(s.fpX, s.fpZ)
    s.fpY = Math.max(groundY + 0.55, damp(s.fpY, groundY + EYE_HEIGHT, 8.5, dt))

    // Calm, natural strolling head-bob synced strictly to movement speed (fades to zero when still)
    const speedNorm = THREE.MathUtils.clamp(actualSpeed / MAX_WALK_SPEED, 0, 1)
    if (speedNorm > 0.02) {
      s.bobPhase += dt * (1.8 + speedNorm * 3.4)
    }
    s.bobAmp = damp(s.bobAmp, speedNorm, 5.5, dt)
    const bobY = Math.sin(s.bobPhase) * 0.022 * s.bobAmp
    const bobSide = Math.cos(s.bobPhase * 0.5) * 0.011 * s.bobAmp

    s.pos.set(s.fpX + rightX * bobSide, s.fpY + bobY, s.fpZ + rightZ * bobSide)
    const cp = Math.cos(s.pitch)
    s.look.set(
      s.pos.x + fwdX * cp * 6,
      s.pos.y + Math.sin(s.pitch) * 6,
      s.pos.z + fwdZ * cp * 6
    )

    camera.position.copy(s.pos)
    camera.lookAt(s.look)

    const prog = THREE.MathUtils.clamp((34 - s.fpZ) / 118, 0, 1)
    if (Math.abs(useValley.getState().scrolled - prog) > 0.01) {
      useValley.getState().set({ scrolled: prog })
    }
  })

  return null
}
