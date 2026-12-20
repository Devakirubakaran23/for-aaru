import { useEffect, useMemo, useRef } from 'react'
import { useFrame } from '@react-three/fiber'
import * as THREE from 'three'
import { heightAt, rng } from './terrain'
import { windUniforms } from '../shaders/wind'
import { SUN, FOG } from './Landscape'
import { tod } from '../night/tod'

/**
 * Centerpiece placement inside the heart of the garden's winding central bend.
 * At z = -18.5, the path curves right to x ≈ +4.0, so the trunk sits ~5.4m left of the path:
 * framed cleanly in the hero view while sweeping boughs arch gracefully overhead.
 */
const SAKURA_X = -1.4
const SAKURA_Z = -18.5
export const SAKURA_COLLIDER = { x: SAKURA_X, z: SAKURA_Z, radius: 1.55 }
/** Swing world-space collider beneath hero bough #0 so player can stand close without clipping through */
export const SAKURA_SWING_COLLIDER = { x: SAKURA_X + 3.44, z: SAKURA_Z + 0.5, radius: 1.32 }
/** Exact world-space framing metadata for the proximity camera lock (read-only by CameraDirector) */
export const SAKURA_SWING_FRAME = {
  ready: false,
  pivotX: SAKURA_X + 3.44,
  pivotY: 4.08,
  pivotZ: SAKURA_Z + 0.5,
  groundY: 0,
  seatY: 0.6,
  yaw: -0.18,
  trunkX: SAKURA_X,
  trunkZ: SAKURA_Z,
}

const QUALITY_COUNTS: Record<string, { sprays: number; leaves: number; fallen: number; drifting: number }> = {
  low: { sprays: 2700, leaves: 420, fallen: 1600, drifting: 190 },
  medium: { sprays: 4400, leaves: 680, fallen: 2700, drifting: 290 },
  high: { sprays: 6400, leaves: 980, fallen: 4200, drifting: 420 },
}

const SWAY_GLSL = /* glsl */ `
  uniform float uSakuraTime;
  vec3 sakuraSway(float t, float flex, float phase) {
    float f = flex * flex;
    float gust = 0.62 + 0.38 * sin(t * 0.29 + 0.6 + phase * 0.15);
    float wx = (sin(t * 0.78 + phase) * 0.54 + sin(t * 1.52 + 1.4 + phase * 1.7) * 0.24 + sin(t * 0.38 + 0.4) * 0.32) * gust;
    float wz = (cos(t * 0.66 + 1.1 + phase * 0.8) * 0.44 + sin(t * 1.28 + 2.2 - phase) * 0.2) * gust;
    float wy = sin(t * 1.08 + flex * 2.8 + phase) * 0.065;
    return vec3(wx * 0.22 * f, wy * f, wz * 0.14 * f);
  }
`

function hash1(n: number) {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453123
  return s - Math.floor(s)
}

function vnoise2(x: number, y: number) {
  const xi = Math.floor(x), yi = Math.floor(y)
  const xf = x - xi, yf = y - yi
  const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf)
  const a = hash1(xi * 13.7 + yi * 57.3)
  const b = hash1((xi + 1) * 13.7 + yi * 57.3)
  const c = hash1(xi * 13.7 + (yi + 1) * 57.3)
  const d = hash1((xi + 1) * 13.7 + (yi + 1) * 57.3)
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v
}

/** Tileable periodic noise for seamless horizontal/vertical bark grain */
function tileNoise(u: number, v: number, freqX: number, freqY: number, seed: number) {
  const x = u * freqX, y = v * freqY
  const xi = Math.floor(x), yi = Math.floor(y)
  const xf = x - xi, yf = y - yi
  const sx = xf * xf * (3 - 2 * xf), sy = yf * yf * (3 - 2 * yf)
  const x0 = ((xi % freqX) + freqX) % freqX
  const x1 = (x0 + 1) % freqX
  const y0 = ((yi % freqY) + freqY) % freqY
  const y1 = (y0 + 1) % freqY
  const a = hash1(x0 * 17.3 + y0 * 59.1 + seed)
  const b = hash1(x1 * 17.3 + y0 * 59.1 + seed)
  const c = hash1(x0 * 17.3 + y1 * 59.1 + seed)
  const d = hash1(x1 * 17.3 + y1 * 59.1 + seed)
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy
}

/**
 * Generates high-detail (512×512) tileable dark cherry bark PBR maps:
 * - Albedo (SRGB): deeply furrowed dark plum-charcoal bark with peeling transverse cherry
 *   lenticels, darker fissure AO, and warm russet-grey highlights on raised plates.
 * - Normal (linear): crisp Sobel normal derived from combined furrow + plate + lenticel heightfield.
 * - Roughness (linear): matte organic bark (0.76–0.98) with zero plastic shine.
 */
function createCherryBarkTextures() {
  const W = 512, H = 512
  const height = new Float32Array(W * H)
  const crackMask = new Float32Array(W * H)
  const lenticelMask = new Float32Array(W * H)
  const lenticelEdge = new Float32Array(W * H)
  const R = rng(709)

  for (let y = 0; y < H; y++) {
    const v = y / H
    for (let x = 0; x < W; x++) {
      const u = x / W
      // Warp domain slightly so vertical furrows meander organically like aged cherry bark
      const warp = (tileNoise(u, v, 8, 8, 3.1) - 0.5) * 0.045
      const uw = (u + warp + 1) % 1
      const f1 = tileNoise(uw, v, 16, 4, 11.7)
      const f2 = tileNoise(uw, v, 32, 8, 29.3)
      const f3 = tileNoise(uw, v, 64, 16, 47.9)
      const micro = tileNoise(u, v, 128, 64, 83.2)

      // Ridge-and-fissure shaping for deep bark plates
      const base = f1 * 0.5 + f2 * 0.3 + f3 * 0.2
      const fissure = Math.pow(Math.abs(base - 0.48) * 2.0, 0.55)
      const idx = y * W + x
      height[idx] = THREE.MathUtils.clamp(fissure * 0.72 + micro * 0.28, 0, 1)
      crackMask[idx] = THREE.MathUtils.clamp(1 - fissure * 1.35, 0, 1)
    }
  }

  // Stamp signature horizontal cherry lenticels (raised transverse bands with dark peeled lips)
  for (let i = 0; i < 620; i++) {
    const cy = Math.floor(R() * H)
    const cx = Math.floor(R() * W)
    const hw = Math.floor(6 + R() * 28)
    const hh = Math.floor(1 + R() * 2.4)
    const strength = 0.4 + R() * 0.6
    const warmShift = 0.75 + R() * 0.5
    for (let dy = -hh - 1; dy <= hh + 1; dy++) {
      const yy = (cy + dy + H) % H
      const absY = Math.abs(dy)
      const wy = Math.max(0, 1 - absY / (hh + 0.65))
      const isEdge = absY === hh || absY === hh + 1
      for (let dx = -hw; dx <= hw; dx++) {
        const xx = (cx + dx + W) % W
        const wx = Math.cos((dx / (hw + 0.6)) * Math.PI * 0.5)
        const idx = yy * W + xx
        if (isEdge) {
          const ev = wx * 0.55 * strength
          if (ev > lenticelEdge[idx]) lenticelEdge[idx] = ev
        } else {
          const val = wx * wy * strength * warmShift
          if (val > lenticelMask[idx]) lenticelMask[idx] = Math.min(1.15, val)
          height[idx] = Math.min(1, height[idx] + wx * wy * 0.22)
        }
      }
    }
  }

  const cAlb = document.createElement('canvas')
  const cNrm = document.createElement('canvas')
  const cRgh = document.createElement('canvas')
  cAlb.width = cNrm.width = cRgh.width = W
  cAlb.height = cNrm.height = cRgh.height = H
  const gAlb = cAlb.getContext('2d')!
  const gNrm = cNrm.getContext('2d')!
  const gRgh = cRgh.getContext('2d')!
  const dAlb = gAlb.createImageData(W, H)
  const dNrm = gNrm.createImageData(W, H)
  const dRgh = gRgh.createImageData(W, H)

  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x
      const p = i * 4
      const h = height[i]
      const crack = crackMask[i]
      const l = lenticelMask[i]
      const le = lenticelEdge[i]
      const lichen = Math.max(0, tileNoise(x / W, y / H, 14, 14, 121.4) - 0.72) * 3.0

      // Dark matte cherry bark: deep charcoal-plum fissures, cool espresso-grey plates, subtle russet lenticels
      let r = 30 + h * 34 - crack * 16 + l * 42 - le * 18 + lichen * 18
      let g = 22 + h * 26 - crack * 13 + l * 28 - le * 15 + lichen * 24
      let b = 22 + h * 23 - crack * 11 + l * 20 - le * 13 + lichen * 14
      dAlb.data[p] = THREE.MathUtils.clamp(Math.round(r), 8, 255)
      dAlb.data[p + 1] = THREE.MathUtils.clamp(Math.round(g), 7, 255)
      dAlb.data[p + 2] = THREE.MathUtils.clamp(Math.round(b), 7, 255)
      dAlb.data[p + 3] = 255

      // Crisp Sobel normal map capturing deep bark furrows & transverse lenticel bands
      const xm = (x - 1 + W) % W, xp = (x + 1) % W
      const ym = (y - 1 + H) % H, yp = (y + 1) % H
      const dx = (height[y * W + xp] - height[y * W + xm]) * 5.2
      const dy = (height[yp * W + x] - height[ym * W + x]) * 5.2
      const invLen = 1 / Math.sqrt(dx * dx + dy * dy + 1)
      dNrm.data[p] = Math.round((-dx * invLen * 0.5 + 0.5) * 255)
      dNrm.data[p + 1] = Math.round((-dy * invLen * 0.5 + 0.5) * 255)
      dNrm.data[p + 2] = Math.round((invLen * 0.5 + 0.5) * 255)
      dNrm.data[p + 3] = 255

      // Strictly matte organic bark roughness (0.76–0.98)
      const rough = THREE.MathUtils.clamp(0.95 - l * 0.14 - crack * 0.08 + lichen * 0.06, 0.76, 0.98)
      const rv = Math.round(rough * 255)
      dRgh.data[p] = dRgh.data[p + 1] = dRgh.data[p + 2] = rv
      dRgh.data[p + 3] = 255
    }
  }
  gAlb.putImageData(dAlb, 0, 0)
  gNrm.putImageData(dNrm, 0, 0)
  gRgh.putImageData(dRgh, 0, 0)

  const makeTex = (canvas: HTMLCanvasElement, isColor: boolean) => {
    const t = new THREE.CanvasTexture(canvas)
    t.wrapS = THREE.RepeatWrapping
    t.wrapT = THREE.RepeatWrapping
    t.anisotropy = 4
    t.colorSpace = isColor ? THREE.SRGBColorSpace : THREE.NoColorSpace
    t.needsUpdate = true
    return t
  }

  return {
    map: makeTex(cAlb, true),
    normalMap: makeTex(cNrm, false),
    roughnessMap: makeTex(cRgh, false),
  }
}

/**
 * Generates a crisp 2×2 botanical atlas (1024×1024) of 4 distinct, airy sakura twig sprays.
 * Leaves ~45–55% open transparent sky gaps between individual 5-petal cleft cherry blossoms,
 * slender dark twiglets, pedicel stems, unopened rose buds, and rare tiny spring bronze leaves.
 * Zero puffy blobs or dense stamped discs!
 */
function createBlossomSprayAtlas() {
  const S = 1024
  const CELL = 512
  const canvas = document.createElement('canvas')
  canvas.width = S
  canvas.height = S
  const ctx = canvas.getContext('2d')!
  const R = rng(928)

  ctx.clearRect(0, 0, S, S)

  const drawSakuraBlossom = (
    ox: number,
    oy: number,
    cx: number,
    cy: number,
    radius: number,
    rot: number,
    tone: number,
    tilt = 1.0
  ) => {
    ctx.save()
    ctx.translate(ox + cx, oy + cy)
    ctx.rotate(rot)
    ctx.scale(1, tilt)

    // Subtle deep crimson calyx / shadow cup beneath petals
    ctx.fillStyle = 'rgba(116, 40, 62, 0.34)'
    ctx.beginPath()
    ctx.arc(0, 2, radius * 0.34, 0, Math.PI * 2)
    ctx.fill()

    // 5 authentic notched sakura petals with delicate blush-to-ivory translucency
    for (let p = 0; p < 5; p++) {
      ctx.save()
      ctx.rotate((p / 5) * Math.PI * 2 + (R() - 0.5) * 0.16)
      const pw = radius * (0.4 + R() * 0.08)
      const pl = radius * (0.94 + R() * 0.12)

      const pg = ctx.createRadialGradient(pl * 0.12, 0, pl * 0.06, pl * 0.46, 0, pl * 0.96)
      const r0 = Math.round(240 + tone * 14)
      const g0 = Math.round(158 + tone * 52)
      const b0 = Math.round(186 + tone * 40)
      pg.addColorStop(0, `rgba(${r0}, ${g0}, ${b0}, 1.0)`)
      pg.addColorStop(0.45, `rgba(252, ${Math.round(216 + tone * 28)}, ${Math.round(229 + tone * 20)}, 1.0)`)
      pg.addColorStop(0.82, `rgba(255, ${Math.round(240 + tone * 12)}, ${Math.round(246 + tone * 7)}, 0.98)`)
      pg.addColorStop(1, 'rgba(255, 250, 252, 0.96)')

      ctx.fillStyle = pg
      ctx.beginPath()
      ctx.moveTo(0, 0)
      ctx.bezierCurveTo(pl * 0.22, -pw, pl * 0.82, -pw * 0.96, pl, -pw * 0.24)
      // Signature cherry-petal cleft notch at the tip
      ctx.quadraticCurveTo(pl * 0.79, 0, pl, pw * 0.24)
      ctx.bezierCurveTo(pl * 0.82, pw * 0.96, pl * 0.22, pw, 0, 0)
      ctx.fill()

      // Delicate translucent petal veins
      ctx.strokeStyle = 'rgba(218, 128, 160, 0.26)'
      ctx.lineWidth = 1.05
      ctx.beginPath()
      ctx.moveTo(pl * 0.12, 0)
      ctx.lineTo(pl * 0.68, 0)
      ctx.moveTo(pl * 0.16, 0)
      ctx.quadraticCurveTo(pl * 0.42, -pw * 0.3, pl * 0.56, -pw * 0.36)
      ctx.moveTo(pl * 0.16, 0)
      ctx.quadraticCurveTo(pl * 0.42, pw * 0.3, pl * 0.56, pw * 0.36)
      ctx.stroke()

      ctx.restore()
    }

    // Crimson-rose center eye
    const eye = ctx.createRadialGradient(0, 0, 0, 0, 0, radius * 0.26)
    eye.addColorStop(0, 'rgba(136, 36, 64, 0.96)')
    eye.addColorStop(0.55, 'rgba(212, 88, 124, 0.72)')
    eye.addColorStop(1, 'rgba(244, 174, 198, 0.0)')
    ctx.fillStyle = eye
    ctx.beginPath()
    ctx.arc(0, 0, radius * 0.26, 0, Math.PI * 2)
    ctx.fill()

    // Fine pale filaments + golden pollen anthers
    for (let s = 0; s < 11; s++) {
      const sa = (s / 11) * Math.PI * 2 + (R() - 0.5) * 0.35
      const sr = radius * (0.2 + R() * 0.16)
      ctx.strokeStyle = 'rgba(232, 192, 146, 0.86)'
      ctx.lineWidth = 0.95
      ctx.beginPath()
      ctx.moveTo(0, 0)
      ctx.lineTo(Math.cos(sa) * sr, Math.sin(sa) * sr)
      ctx.stroke()
      ctx.fillStyle = 'rgba(226, 168, 66, 0.95)'
      ctx.beginPath()
      ctx.arc(Math.cos(sa) * sr, Math.sin(sa) * sr, 1.7, 0, Math.PI * 2)
      ctx.fill()
    }
    ctx.restore()
  }

  const drawBud = (ox: number, oy: number, cx: number, cy: number, rot: number, sz: number) => {
    ctx.save()
    ctx.translate(ox + cx, oy + cy)
    ctx.rotate(rot)
    // Tiny reddish-green sepal base
    ctx.fillStyle = 'rgba(104, 48, 42, 0.96)'
    ctx.beginPath()
    ctx.moveTo(-sz * 0.45, sz * 0.55)
    ctx.lineTo(0, sz * 1.15)
    ctx.lineTo(sz * 0.45, sz * 0.55)
    ctx.closePath()
    ctx.fill()
    // Plump rose-pink unopened bud
    const bg = ctx.createLinearGradient(0, sz * 0.7, 0, -sz)
    bg.addColorStop(0, 'rgba(198, 76, 114, 1.0)')
    bg.addColorStop(0.55, 'rgba(236, 134, 168, 1.0)')
    bg.addColorStop(1, 'rgba(255, 224, 236, 0.98)')
    ctx.fillStyle = bg
    ctx.beginPath()
    ctx.ellipse(0, 0, sz * 0.62, sz * 0.95, 0, 0, Math.PI * 2)
    ctx.fill()
    ctx.restore()
  }

  const drawTinyLeaf = (ox: number, oy: number, cx: number, cy: number, rot: number, len: number, hueShift = 0) => {
    ctx.save()
    ctx.translate(ox + cx, oy + cy)
    ctx.rotate(rot)
    const grd = ctx.createLinearGradient(0, 0, len, 0)
    if (hueShift > 0.5) {
      // Young bronze-green cherry spring leaf
      grd.addColorStop(0, 'rgba(68, 86, 36, 0.96)')
      grd.addColorStop(0.58, 'rgba(112, 120, 52, 0.95)')
      grd.addColorStop(1, 'rgba(150, 96, 68, 0.92)')
    } else {
      // Fresh matte cherry-green leaf with soft olive-bronze margin
      grd.addColorStop(0, 'rgba(54, 88, 34, 0.96)')
      grd.addColorStop(0.62, 'rgba(86, 126, 48, 0.95)')
      grd.addColorStop(1, 'rgba(118, 134, 62, 0.92)')
    }
    ctx.fillStyle = grd
    const teeth = 6
    const maxW = len * 0.28
    ctx.beginPath()
    ctx.moveTo(0, 0)
    // Upper serrated cherry-leaf edge
    for (let i = 1; i <= teeth; i++) {
      const t0 = (i - 0.55) / (teeth + 0.5)
      const t1 = i / (teeth + 0.5)
      const env0 = Math.sin(t0 * Math.PI)
      const env1 = Math.sin(t1 * Math.PI)
      ctx.lineTo(len * t0, -maxW * env0 * 1.12)
      ctx.lineTo(len * t1, -maxW * env1 * 0.88)
    }
    ctx.lineTo(len, 0)
    // Lower serrated cherry-leaf edge
    for (let i = teeth; i >= 1; i--) {
      const t0 = (i - 0.55) / (teeth + 0.5)
      const t1 = i / (teeth + 0.5)
      const env0 = Math.sin(t0 * Math.PI)
      const env1 = Math.sin(t1 * Math.PI)
      ctx.lineTo(len * t1, maxW * env1 * 0.88)
      ctx.lineTo(len * t0, maxW * env0 * 1.12)
    }
    ctx.closePath()
    ctx.fill()
    // Subtle midrib & delicate lateral veins
    ctx.strokeStyle = 'rgba(148, 168, 92, 0.45)'
    ctx.lineWidth = 1.05
    ctx.beginPath()
    ctx.moveTo(0, 0)
    ctx.lineTo(len * 0.88, 0)
    for (let i = 1; i <= 4; i++) {
      const vx = len * (0.18 + i * 0.16)
      const vw = maxW * Math.sin((vx / len) * Math.PI) * 0.72
      ctx.moveTo(vx, 0)
      ctx.lineTo(vx + len * 0.08, -vw)
      ctx.moveTo(vx, 0)
      ctx.lineTo(vx + len * 0.08, vw)
    }
    ctx.stroke()
    ctx.restore()
  }

  const drawTwig = (ox: number, oy: number, pts: [number, number][], width: number) => {
    ctx.save()
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctx.strokeStyle = 'rgba(46, 28, 26, 0.96)'
    ctx.lineWidth = width
    ctx.beginPath()
    ctx.moveTo(ox + pts[0][0], oy + pts[0][1])
    for (let i = 1; i < pts.length; i++) ctx.lineTo(ox + pts[i][0], oy + pts[i][1])
    ctx.stroke()
    ctx.restore()
  }

  const drawPedicel = (ox: number, oy: number, x0: number, y0: number, x1: number, y1: number) => {
    ctx.save()
    ctx.strokeStyle = 'rgba(120, 62, 60, 0.9)'
    ctx.lineWidth = 2.0
    ctx.beginPath()
    ctx.moveTo(ox + x0, oy + y0)
    ctx.quadraticCurveTo(ox + (x0 + x1) * 0.5 + (R() - 0.5) * 14, oy + (y0 + y1) * 0.5 - 6, ox + x1, oy + y1)
    ctx.stroke()
    ctx.restore()
  }

  // ---- Cell (0,0): Airy arched twig with 8 delicate 5-petal blossoms, buds & serrated leaves ----
  {
    const ox = 0, oy = 0
    drawTwig(ox, oy, [[215, 456], [232, 344], [268, 240], [326, 146], [392, 92]], 6.2)
    drawTwig(ox, oy, [[240, 314], [156, 250], [92, 206]], 3.8)
    drawTwig(ox, oy, [[276, 224], [362, 202]], 3.2)
    drawTinyLeaf(ox, oy, 226, 355, -2.35, 58, 0.2)
    drawTinyLeaf(ox, oy, 252, 304, -0.42, 52, 0.8)
    drawTinyLeaf(ox, oy, 204, 272, 2.55, 46, 0.3)
    drawTinyLeaf(ox, oy, 294, 212, 0.35, 44, 0.7)

    const blooms: [number, number, number, number, number][] = [
      [118, 212, 44, 0.85, 0.94],
      [188, 252, 50, 0.72, 0.98],
      [248, 310, 42, 0.55, 0.88],
      [268, 196, 52, 0.9, 1.0],
      [350, 198, 40, 0.65, 0.85],
      [320, 128, 46, 0.92, 0.95],
      [216, 168, 38, 0.78, 0.82],
      [392, 96, 34, 0.88, 0.9],
    ]
    blooms.forEach(([bx, by, rad, tone, tilt]) => {
      drawPedicel(ox, oy, bx * 0.65 + 88, by * 0.65 + 90, bx, by)
      drawSakuraBlossom(ox, oy, bx, by, rad, R() * Math.PI * 2, tone, tilt)
    })
    drawBud(ox, oy, 92, 186, -0.8, 11)
    drawBud(ox, oy, 424, 114, 1.1, 10)
    drawBud(ox, oy, 284, 96, -0.2, 11)
  }

  // ---- Cell (1,0): Forked spray with airy central cluster & serrated spring leaves ----
  {
    const ox = CELL, oy = 0
    drawTwig(ox, oy, [[262, 462], [250, 346], [238, 232], [198, 118]], 6.0)
    drawTwig(ox, oy, [[250, 318], [344, 248], [412, 196]], 4.0)
    drawTwig(ox, oy, [[242, 240], [140, 190], [88, 152]], 3.6)
    drawTinyLeaf(ox, oy, 256, 346, -0.5, 56, 0.1)
    drawTinyLeaf(ox, oy, 244, 336, -2.6, 48, 0.8)
    drawTinyLeaf(ox, oy, 306, 266, 0.45, 50, 0.3)
    drawTinyLeaf(ox, oy, 184, 210, -2.2, 42, 0.7)

    const blooms: [number, number, number, number, number][] = [
      [254, 248, 54, 0.82, 0.98],
      [182, 206, 48, 0.68, 0.92],
      [336, 242, 50, 0.86, 0.9],
      [406, 186, 42, 0.92, 0.86],
      [108, 162, 40, 0.78, 0.88],
      [208, 128, 48, 0.95, 0.96],
      [292, 146, 42, 0.74, 0.84],
      [212, 336, 44, 0.56, 0.9],
      [304, 316, 40, 0.62, 0.85],
    ]
    blooms.forEach(([bx, by, rad, tone, tilt]) => {
      drawPedicel(ox, oy, 248, 260, bx, by)
      drawSakuraBlossom(ox, oy, bx, by, rad, R() * Math.PI * 2, tone, tilt)
    })
    drawBud(ox, oy, 162, 108, -0.5, 11)
    drawBud(ox, oy, 386, 134, 0.6, 10)
    drawBud(ox, oy, 428, 232, 1.3, 9.5)
  }

  // ---- Cell (0,1): Delicate feathery outer tip spray with tender serrated leaves ----
  {
    const ox = 0, oy = CELL
    drawTwig(ox, oy, [[256, 454], [264, 326], [244, 204], [258, 92]], 4.8)
    drawTwig(ox, oy, [[258, 286], [156, 224]], 3.0)
    drawTwig(ox, oy, [[252, 234], [358, 182]], 3.0)
    drawTinyLeaf(ox, oy, 262, 356, -2.0, 54, 0.2)
    drawTinyLeaf(ox, oy, 264, 318, -0.35, 48, 0.8)
    drawTinyLeaf(ox, oy, 224, 242, -2.4, 42, 0.4)

    const blooms: [number, number, number, number, number][] = [
      [162, 218, 46, 0.92, 0.94],
      [256, 196, 48, 0.84, 0.96],
      [352, 178, 44, 0.9, 0.88],
      [262, 104, 42, 0.96, 0.92],
      [220, 294, 40, 0.72, 0.86],
      [314, 268, 38, 0.76, 0.84],
    ]
    blooms.forEach(([bx, by, rad, tone, tilt]) => {
      drawPedicel(ox, oy, 254, 240, bx, by)
      drawSakuraBlossom(ox, oy, bx, by, rad, R() * Math.PI * 2, tone, tilt)
    })
    drawBud(ox, oy, 118, 184, -0.9, 10.5)
    drawBud(ox, oy, 396, 146, 0.95, 10)
    drawBud(ox, oy, 212, 128, -0.35, 10)
    drawBud(ox, oy, 310, 108, 0.35, 9.5)
  }

  // ---- Cell (1,1): Loose asymmetric floret spray with paired serrated cherry leaves ----
  {
    const ox = CELL, oy = CELL
    drawTwig(ox, oy, [[146, 412], [220, 318], [296, 224], [368, 144]], 4.4)
    drawTwig(ox, oy, [[258, 272], [174, 188]], 2.8)
    drawTwig(ox, oy, [[242, 290], [364, 278]], 2.8)
    drawTinyLeaf(ox, oy, 206, 336, -0.2, 54, 0.7)
    drawTinyLeaf(ox, oy, 222, 312, 2.35, 50, 0.2)
    drawTinyLeaf(ox, oy, 296, 226, 0.55, 44, 0.3)

    const blooms: [number, number, number, number, number][] = [
      [182, 182, 46, 0.86, 0.92],
      [288, 224, 52, 0.78, 0.98],
      [362, 146, 42, 0.94, 0.9],
      [358, 282, 44, 0.7, 0.86],
      [208, 318, 46, 0.6, 0.9],
      [252, 132, 38, 0.88, 0.85],
    ]
    blooms.forEach(([bx, by, rad, tone, tilt]) => {
      drawPedicel(ox, oy, 256, 256, bx, by)
      drawSakuraBlossom(ox, oy, bx, by, rad, R() * Math.PI * 2, tone, tilt)
    })
    drawBud(ox, oy, 138, 224, -1.0, 10)
    drawBud(ox, oy, 408, 198, 1.0, 9.5)
    drawBud(ox, oy, 306, 336, 0.5, 9.5)
  }

  const tex = new THREE.CanvasTexture(canvas)
  tex.colorSpace = THREE.SRGBColorSpace
  tex.anisotropy = 4
  tex.needsUpdate = true
  return tex
}

/**
 * Generates an airy, lacy dappled ground shadow map so the tree sits deeply grounded
 * even from distances beyond the directional shadow frustum.
 */
function createDappledGroundShadowTexture() {
  const S = 256
  const canvas = document.createElement('canvas')
  canvas.width = S
  canvas.height = S
  const ctx = canvas.getContext('2d')!
  const R = rng(349)

  ctx.clearRect(0, 0, S, S)

  // Lacy irregular dappled patches mirroring the asymmetrical bough spread
  for (let i = 0; i < 64; i++) {
    const ang = R() * Math.PI * 2
    const r = Math.pow(R(), 0.72) * S * 0.36
    const x = S * 0.5 + Math.cos(ang) * r * 1.1
    const y = S * 0.5 + Math.sin(ang) * r * 0.92
    const pr = 11 + R() * 22
    const g = ctx.createRadialGradient(x, y, 1, x, y, pr)
    g.addColorStop(0, 'rgba(16, 18, 10, 0.13)')
    g.addColorStop(1, 'rgba(16, 18, 10, 0.0)')
    ctx.fillStyle = g
    ctx.beginPath()
    ctx.arc(x, y, pr, 0, Math.PI * 2)
    ctx.fill()
  }

  // Tight grounded contact AO under trunk base & flared roots
  const core = ctx.createRadialGradient(S * 0.5, S * 0.5, 3, S * 0.5, S * 0.5, S * 0.2)
  core.addColorStop(0, 'rgba(8, 10, 4, 0.56)')
  core.addColorStop(0.55, 'rgba(14, 16, 8, 0.2)')
  core.addColorStop(1, 'rgba(14, 16, 8, 0.0)')
  ctx.fillStyle = core
  ctx.beginPath()
  ctx.arc(S * 0.5, S * 0.5, S * 0.2, 0, Math.PI * 2)
  ctx.fill()

  const tex = new THREE.CanvasTexture(canvas)
  tex.colorSpace = THREE.SRGBColorSpace
  tex.needsUpdate = true
  return tex
}

/**
 * Dedicated alpha-cutout cherry foliage spray texture (512×512) of delicate serrated
 * green and bronze-green young sakura leaves on slender dark twiglets.
 */
function createSerratedLeafSprayTexture() {
  const S = 512
  const canvas = document.createElement('canvas')
  canvas.width = S
  canvas.height = S
  const ctx = canvas.getContext('2d')!
  const R = rng(1217)
  ctx.clearRect(0, 0, S, S)

  // Slender dark forked twiglets
  ctx.lineCap = 'round'
  ctx.strokeStyle = 'rgba(46, 30, 26, 0.95)'
  ctx.lineWidth = 4.5
  ctx.beginPath()
  ctx.moveTo(256, 452)
  ctx.quadraticCurveTo(248, 320, 262, 160)
  ctx.stroke()
  ctx.lineWidth = 2.8
  ctx.beginPath()
  ctx.moveTo(254, 340)
  ctx.lineTo(154, 244)
  ctx.moveTo(258, 290)
  ctx.lineTo(356, 204)
  ctx.stroke()

  const drawLeaf = (cx: number, cy: number, rot: number, len: number, bronze: number) => {
    ctx.save()
    ctx.translate(cx, cy)
    ctx.rotate(rot)
    const grd = ctx.createLinearGradient(0, 0, len, 0)
    if (bronze > 0.52) {
      grd.addColorStop(0, 'rgba(70, 88, 36, 0.96)')
      grd.addColorStop(0.55, 'rgba(116, 122, 54, 0.95)')
      grd.addColorStop(1, 'rgba(156, 98, 70, 0.92)')
    } else {
      grd.addColorStop(0, 'rgba(54, 92, 34, 0.96)')
      grd.addColorStop(0.6, 'rgba(88, 134, 52, 0.95)')
      grd.addColorStop(1, 'rgba(124, 146, 68, 0.92)')
    }
    ctx.fillStyle = grd
    const teeth = 8
    const maxW = len * 0.27
    ctx.beginPath()
    ctx.moveTo(0, 0)
    for (let i = 1; i <= teeth; i++) {
      const t0 = (i - 0.55) / (teeth + 0.45)
      const t1 = i / (teeth + 0.45)
      ctx.lineTo(len * t0, -maxW * Math.sin(t0 * Math.PI) * 1.13)
      ctx.lineTo(len * t1, -maxW * Math.sin(t1 * Math.PI) * 0.87)
    }
    ctx.lineTo(len, 0)
    for (let i = teeth; i >= 1; i--) {
      const t0 = (i - 0.55) / (teeth + 0.45)
      const t1 = i / (teeth + 0.45)
      ctx.lineTo(len * t1, maxW * Math.sin(t1 * Math.PI) * 0.87)
      ctx.lineTo(len * t0, maxW * Math.sin(t0 * Math.PI) * 1.13)
    }
    ctx.closePath()
    ctx.fill()

    // Crisp central vein and arched side veins
    ctx.strokeStyle = 'rgba(158, 182, 98, 0.48)'
    ctx.lineWidth = 1.4
    ctx.beginPath()
    ctx.moveTo(0, 0)
    ctx.lineTo(len * 0.9, 0)
    for (let i = 1; i <= 5; i++) {
      const vx = len * (0.14 + i * 0.145)
      const vw = maxW * Math.sin((vx / len) * Math.PI) * 0.72
      ctx.moveTo(vx, 0)
      ctx.lineTo(vx + len * 0.08, -vw)
      ctx.moveTo(vx, 0)
      ctx.lineTo(vx + len * 0.08, vw)
    }
    ctx.stroke()
    ctx.restore()
  }

  const leaves: [number, number, number, number][] = [
    [252, 344, -2.42, 138],
    [258, 336, -0.58, 132],
    [256, 280, -2.18, 128],
    [262, 260, -0.45, 134],
    [258, 198, -1.78, 124],
    [264, 188, -1.16, 120],
    [168, 256, -2.55, 108],
    [342, 218, -0.22, 110],
    [232, 382, 2.75, 92],
  ]
  leaves.forEach(([x, y, ang, len]) => {
    drawLeaf(x + (R() - 0.5) * 10, y + (R() - 0.5) * 10, ang + (R() - 0.5) * 0.18, len * (0.9 + R() * 0.18), R())
  })

  const tex = new THREE.CanvasTexture(canvas)
  tex.colorSpace = THREE.SRGBColorSpace
  tex.anisotropy = 4
  tex.needsUpdate = true
  return tex
}

/**
 * Single gently cupped, notched 5-petal-derived cherry blossom petal for carpet & drifting.
 */
function createCurvedPetalGeometry(width = 0.064, length = 0.084) {
  const g = new THREE.BufferGeometry()
  const hw = width * 0.5
  const pos = new Float32Array([
    0, 0, -length * 0.45,
    -hw, 0.008, -length * 0.04,
    0, -0.004, 0.0,
    hw, 0.008, -length * 0.04,
    -hw * 0.66, 0.014, length * 0.48,
    0, 0.007, length * 0.27,
    hw * 0.66, 0.014, length * 0.48,
  ])
  const idx = [0, 1, 2, 0, 2, 3, 1, 4, 5, 1, 5, 2, 2, 5, 6, 2, 6, 3]
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3))
  g.setIndex(idx)
  g.computeVertexNormals()
  return g
}

/**
 * Smoothly curved, organic notched heart-shaped sakura petal (16-segment cupped surface)
 * for close-up realism while falling and tumbling in the breeze.
 */
function createOrganicFallingPetalGeometry(width = 0.072, length = 0.094) {
  const g = new THREE.BufferGeometry()
  const rows = 5
  const cols = 4
  const pos: number[] = []
  const idx: number[] = []
  for (let r = 0; r <= rows; r++) {
    const v = r / rows // 0 = base attachment, 1 = notched petal tip
    // Natural obovate sakura petal silhouette flaring smoothly toward the tip
    const halfW = width * 0.5 * Math.pow(Math.sin(Math.pow(v, 0.68) * Math.PI * 0.86), 0.72) * (v < 0.04 ? 0.18 : 1.0)
    // Gentle longitudinal bow along the petal spine
    const spineY = -Math.sin(v * Math.PI) * length * 0.11 + v * v * length * 0.08
    for (let c = 0; c <= cols; c++) {
      const u = (c / cols) * 2 - 1 // -1 .. +1 across width
      const absU = Math.abs(u)
      // Signature cleft notch right at the tip center (u=0, v=1)
      const notch = v > 0.78 ? Math.pow((v - 0.78) / 0.22, 1.4) * Math.exp(-(u * u) / 0.14) * length * 0.19 : 0
      const x = u * halfW
      const z = (v - 0.45) * length - notch
      // Organic transverse cupping + delicate curled edge lift
      const cupY = (u * u) * width * 0.2 + Math.sin(absU * Math.PI) * 0.002
      pos.push(x, spineY + cupY, z)
    }
  }
  const stride = cols + 1
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const a = r * stride + c
      const b = a + 1
      const d = (r + 1) * stride + c
      const e = d + 1
      idx.push(a, d, b, b, d, e)
    }
  }
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3))
  g.setIndex(idx)
  g.computeVertexNormals()
  return g
}

/**
 * Curved, gently twisted serrated cherry leaf geometry for occasional drifting green/bronze leaves.
 */
function createOrganicFallingLeafGeometry(width = 0.068, length = 0.148) {
  const g = new THREE.BufferGeometry()
  const rows = 6
  const cols = 4
  const pos: number[] = []
  const idx: number[] = []
  for (let r = 0; r <= rows; r++) {
    const v = r / rows
    // Lanceolate serrated contour (subtle tooth ripple along the outer edge)
    const serrate = r > 0 && r < rows ? (r % 2 === 1 ? 1.12 : 0.88) : 1.0
    const halfW = width * 0.5 * Math.sin(Math.pow(v, 0.82) * Math.PI) * serrate
    const archY = Math.sin(v * Math.PI) * 0.016 - v * 0.008
    for (let c = 0; c <= cols; c++) {
      const u = (c / cols) * 2 - 1
      const absU = Math.abs(u)
      // Gentle V-fold along midrib + subtle spiral aerodynamic twist
      const vFold = absU * width * 0.16
      const twist = (v - 0.5) * u * 0.014
      pos.push(u * halfW, archY + vFold + twist, (v - 0.48) * length)
    }
  }
  const stride = cols + 1
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const a = r * stride + c
      const b = a + 1
      const d = (r + 1) * stride + c
      const e = d + 1
      idx.push(a, d, b, b, d, e)
    }
  }
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3))
  g.setIndex(idx)
  g.computeVertexNormals()
  return g
}

/**
 * Builds a delicate 3D curved blossom-sprig cluster (2 softly arched, non-orthogonal cards at ~62°).
 * Keeps triangle count super lightweight (16 tris/sprig) while eliminating flat single-plane look
 * AND avoiding boxy 90° X-planes!
 */
function createDelicateSprigGeometry(size = 0.56) {
  const makeCard = (rotY: number, tiltX: number, offX: number, offZ: number) => {
    const p = new THREE.PlaneGeometry(size, size, 2, 2)
    const pos = p.attributes.position
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), y = pos.getY(i)
      // Gentle living cup curve so sprays catch side/back light naturally
      pos.setZ(i, -(x * x + y * y) * 0.48)
    }
    p.rotateX(tiltX)
    p.rotateY(rotY)
    p.translate(offX, 0, offZ)
    p.computeVertexNormals()
    const norm = p.attributes.normal
    const n = new THREE.Vector3()
    for (let i = 0; i < norm.count; i++) {
      n.set(norm.getX(i), norm.getY(i), norm.getZ(i))
      n.lerp(new THREE.Vector3(0, 1, 0), 0.42).normalize()
      norm.setXYZ(i, n.x, n.y, n.z)
    }
    return p
  }

  const c1 = makeCard(-0.25, 0.22, -0.04, 0.02)
  const c2 = makeCard(Math.PI * 0.36, -0.18, 0.04, -0.02)

  const out = new THREE.BufferGeometry()
  const merge = (a: Float32Array, b: Float32Array) => {
    const r = new Float32Array(a.length + b.length)
    r.set(a, 0)
    r.set(b, a.length)
    return r
  }
  out.setAttribute('position', new THREE.BufferAttribute(merge(c1.attributes.position.array as Float32Array, c2.attributes.position.array as Float32Array), 3))
  out.setAttribute('normal', new THREE.BufferAttribute(merge(c1.attributes.normal.array as Float32Array, c2.attributes.normal.array as Float32Array), 3))
  out.setAttribute('uv', new THREE.BufferAttribute(merge(c1.attributes.uv.array as Float32Array, c2.attributes.uv.array as Float32Array), 2))
  const i1 = Array.from(c1.index!.array)
  const i2 = Array.from(c2.index!.array).map((idx) => idx + c1.attributes.position.count)
  out.setIndex([...i1, ...i2])
  c1.dispose()
  c2.dispose()
  return out
}

interface BranchBuf {
  pos: number[]
  norm: number[]
  uv: number[]
  flex: number[]
  moss: number[]
  baseAO: number[]
  idx: number[]
}

/**
 * Appends a gnarled, organically fluted, tapered branch tube along a CatmullRom spline.
 * Recomputes true vertex normals from displaced vertices (seam-averaged across j=0/radialSegs)
 * so every bark ridge, knot, and flared root buttress catches raking sunlight realistically!
 */
function appendBranch(
  points: THREE.Vector3[],
  rStart: number,
  rEnd: number,
  tubularSegs: number,
  radialSegs: number,
  flexStart: number,
  flexEnd: number,
  gnarl: number,
  seed: number,
  mossBase: number,
  out: BranchBuf,
  rootFlareStrength = 0,
  rootLobes: number[] = []
) {
  const curve = new THREE.CatmullRomCurve3(points, false, 'catmullrom', 0.5)
  const len = curve.getLength()
  const baseVert = out.pos.length / 3
  const row = radialSegs + 1

  const tangent = new THREE.Vector3()
  const normal = new THREE.Vector3()
  const binormal = new THREE.Vector3()
  const upRef = new THREE.Vector3()
  const p = new THREE.Vector3()
  const v = new THREE.Vector3()
  const prevT = new THREE.Vector3(0, 1, 0)

  const ringPos: THREE.Vector3[] = new Array((tubularSegs + 1) * row)

  for (let i = 0; i <= tubularSegs; i++) {
    const t = i / tubularSegs
    curve.getPointAt(t, p)
    curve.getTangentAt(t, tangent).normalize()

    if (i === 0) {
      upRef.set(Math.abs(tangent.z) > 0.9 ? 1 : 0, 0, Math.abs(tangent.z) > 0.9 ? 0 : 1)
      normal.crossVectors(tangent, upRef).normalize()
    } else {
      const rotQ = new THREE.Quaternion().setFromUnitVectors(prevT, tangent)
      normal.applyQuaternion(rotQ).normalize()
    }
    prevT.copy(tangent)
    binormal.crossVectors(tangent, normal).normalize()

    const flareFactor = rootFlareStrength > 0 && t < 0.28 ? Math.pow(1 - t / 0.28, 2.25) * rootFlareStrength : 0
    // Natural gnarled burls/swells along old cherry limbs
    const burl = 1 + gnarl * 0.48 * Math.sin(t * 11.5 + seed * 2.3) + gnarl * 0.22 * Math.sin(t * 23.0 + seed * 0.9)
    const collar = t < 0.1 && rootFlareStrength === 0 ? 1 + (1 - t / 0.1) * 0.22 : 1
    const r = THREE.MathUtils.lerp(rStart, rEnd, Math.pow(t, 0.7)) * (1 + flareFactor) * burl * collar
    const flex = THREE.MathUtils.lerp(flexStart, flexEnd, t)
    const vCoord = t * Math.max(0.85, len * 0.58)
    const uScale = Math.max(1, Math.round(rStart * 3.1))

    for (let j = 0; j <= radialSegs; j++) {
      // Wrap j === radialSegs identically to j === 0 to guarantee seamless displaced normals
      const jj = j === radialSegs ? 0 : j
      const a = (jj / radialSegs) * Math.PI * 2
      const ca = Math.cos(a), sa = Math.sin(a)
      v.set(
        normal.x * ca + binormal.x * sa,
        normal.y * ca + binormal.y * sa,
        normal.z * ca + binormal.z * sa
      ).normalize()

      // Buttress fluting aligned with actual surface roots on the main trunk
      let buttress = 0
      if (rootLobes.length > 0 && flareFactor > 0.001) {
        const worldAng = Math.atan2(v.z, v.x)
        for (let l = 0; l < rootLobes.length; l++) {
          const diff = Math.atan2(Math.sin(worldAng - rootLobes[l]), Math.cos(worldAng - rootLobes[l]))
          buttress += Math.exp(-(diff * diff) / 0.22) * flareFactor * 0.62
        }
      }

      const barkFlute = 1 + gnarl * (
        Math.sin(a * 3 + t * 8.5 + seed * 1.7) * 0.32 +
        Math.cos(a * 5 - t * 6.0 + seed * 3.1) * 0.16 +
        (vnoise2(a * 2.4 + seed, t * 8.2) - 0.5) * 0.52
      )
      const rad = r * (barkFlute + buttress)
      const px = p.x + v.x * rad
      const py = p.y + v.y * rad
      const pz = p.z + v.z * rad
      ringPos[i * row + j] = new THREE.Vector3(px, py, pz)
      out.pos.push(px, py, pz)
      out.norm.push(v.x, v.y, v.z) // overwritten with smooth displaced normals below
      out.uv.push((j / radialSegs) * uScale, vCoord)
      out.flex.push(flex)

      // Subtle damp shadow darkening at the root collar & underside of forks
      const baseAO = rootFlareStrength > 0
        ? THREE.MathUtils.lerp(0.66, 1.0, THREE.MathUtils.smoothstep(t, 0.0, 0.26))
        : THREE.MathUtils.lerp(0.84, 1.0, THREE.MathUtils.smoothstep(t, 0.0, 0.18))
      out.baseAO.push(baseAO)

      const lowMoss = mossBase * THREE.MathUtils.smoothstep(t, 0.5, 0.0)
      const topMoss = Math.max(0, v.y) * 0.26 * THREE.MathUtils.clamp(rStart * 2.4, 0, 1)
      out.moss.push(THREE.MathUtils.clamp(lowMoss + topMoss, 0, 1))
    }
  }

  // Recompute smooth outward vertex normals across actual fluted vertices
  const dU = new THREE.Vector3(), dV = new THREE.Vector3(), nrm = new THREE.Vector3()
  for (let i = 0; i <= tubularSegs; i++) {
    const im = Math.max(0, i - 1), ip = Math.min(tubularSegs, i + 1)
    for (let j = 0; j < radialSegs; j++) {
      const jm = (j - 1 + radialSegs) % radialSegs
      const jp = (j + 1) % radialSegs
      dU.subVectors(ringPos[i * row + jp], ringPos[i * row + jm])
      dV.subVectors(ringPos[ip * row + j], ringPos[im * row + j])
      nrm.crossVectors(dU, dV).normalize()
      if (nrm.lengthSq() < 1e-6) nrm.set(0, 1, 0)
      const outIdx = (baseVert + i * row + j) * 3
      out.norm[outIdx] = nrm.x
      out.norm[outIdx + 1] = nrm.y
      out.norm[outIdx + 2] = nrm.z
      if (j === 0) {
        const seamIdx = (baseVert + i * row + radialSegs) * 3
        out.norm[seamIdx] = nrm.x
        out.norm[seamIdx + 1] = nrm.y
        out.norm[seamIdx + 2] = nrm.z
      }
    }
  }

  for (let i = 0; i < tubularSegs; i++) {
    for (let j = 0; j < radialSegs; j++) {
      const a = baseVert + i * row + j
      const b = baseVert + (i + 1) * row + j
      const c = baseVert + (i + 1) * row + (j + 1)
      const d = baseVert + i * row + (j + 1)
      out.idx.push(a, d, b, b, d, c)
    }
  }
  return curve
}

interface TwigAnchor {
  pos: THREE.Vector3
  dir: THREE.Vector3
  radius: number
  flex: number
  shadeBias: number
  phase: number
}

const driftingVert = /* glsl */ `
  attribute vec4 aSeed;   // xyz: origin on outer twig anchor, w: phase 0..1
  attribute vec4 aPhys;   // x: fall speed (m/s), y: flutter freq, z: sway amp, w: ground offset local Y
  attribute float aSize;
  attribute vec3 aColor;
  uniform float uTime;
  varying vec3 vColor;
  varying vec3 vNormal;
  varying float vAlpha;
  varying float vDist;
  varying float vGlow;
  mat3 rotXYZ(vec3 a){
    float cx=cos(a.x),sx=sin(a.x),cy=cos(a.y),sy=sin(a.y),cz=cos(a.z),sz=sin(a.z);
    return mat3(cy*cz, cy*sz, -sy, sx*sy*cz-cx*sz, sx*sy*sz+cx*cz, sx*cy, cx*sy*cz+sx*sz, cx*sy*sz-sx*cz, cx*cy);
  }
  void main() {
    float pPhase = aSeed.w;
    float fallDist = max(2.2, aSeed.y - aPhys.w + 0.06);
    float airTime = fallDist / max(0.32, aPhys.x);
    float settleTime = 2.2;
    float totalCycle = airTime + settleTime;
    float age = mod(uTime + pPhase * totalCycle, totalCycle);
    float airT = min(age / airTime, 1.0);
    float inAir = 1.0 - smoothstep(0.95, 1.0, airT);
    float settleT = clamp((age - airTime) / settleTime, 0.0, 1.0);

    // Varying organic garden breeze locked at landing timestamp so settled petals stay still on ground
    float breezeTime = min(age, airTime);
    float gustClock = uTime - age + breezeTime;
    float gust = 0.68 + 0.32 * sin(gustClock * 0.24 + pPhase * 9.0) + 0.16 * cos(gustClock * 0.58 + pPhase * 5.0);
    float breezeX = breezeTime * (0.42 + fract(pPhase * 7.3) * 0.52) * gust;
    float breezeZ = breezeTime * (0.14 + (fract(pPhase * 13.1) - 0.38) * 0.36) * gust;

    // Aerodynamic pendulum side-to-side flutter (stalls briefly at turns before banking back)
    float flutterArg = age * aPhys.y + pPhase * 31.4;
    float swayFade = smoothstep(0.0, 0.12, airT) * inAir;
    float pendulumX = sin(flutterArg) * aPhys.z * swayFade;
    float pendulumZ = cos(flutterArg * 0.78 + pPhase * 11.0) * aPhys.z * 0.72 * swayFade;
    // Slight vertical lift at the turning apex of each pendulum swing (real falling-leaf deceleration!)
    float lift = abs(sin(flutterArg)) * 0.065 * swayFade;
    float yAir = aSeed.y - airT * fallDist + lift;
    float yPos = mix(aPhys.w + 0.032, yAir, inAir);

    // Irregular 3D tumbling & spinning coupled to aerodynamic banking
    float bank = cos(flutterArg) * 0.92 * swayFade;
    float spinYaw = (age * (0.65 + fract(pPhase * 8.3) * 0.95) + sin(flutterArg * 0.5) * 0.6) * inAir + pPhase * 6.283;
    float tumblePitch = (age * (0.8 + fract(pPhase * 5.9) * 1.1) + cos(flutterArg * 1.35) * 0.55) * inAir;
    vec3 rotAng = vec3(tumblePitch, spinYaw, bank + sin(age * 1.1 + pPhase * 17.0) * 0.45 * inAir);
    mat3 R = rotXYZ(rotAng);
    vec3 lp = R * (position * aSize);

    // Stop horizontal drift smoothly once settled on the ground
    vec3 center = vec3(aSeed.x + breezeX + pendulumX, yPos, aSeed.z + breezeZ + pendulumZ);
    vec4 wp = modelMatrix * vec4(center + lp, 1.0);
    vec4 mv = viewMatrix * wp;
    vNormal = normalize(mat3(modelMatrix) * (R * normal));
    vColor = aColor;
    vDist = -mv.z;
    vGlow = smoothstep(0.0, 0.35, sin(flutterArg * 0.5)) * 0.14;
    // Softly materialize off outer twig and fade cleanly after gently settling onto ground
    vAlpha = smoothstep(0.0, 0.07, airT) * (1.0 - smoothstep(0.35, 1.0, settleT)) * smoothstep(145.0, 38.0, vDist);
    gl_Position = projectionMatrix * mv;
  }
`

const driftingFrag = /* glsl */ `
  uniform vec3 uSun;
  uniform vec3 uFog;
  uniform float uDusk, uNight;
  varying vec3 vColor;
  varying vec3 vNormal;
  varying float vAlpha;
  varying float vDist;
  varying float vGlow;
  void main() {
    if (vAlpha < 0.02) discard;
    float ndl = abs(dot(normalize(vNormal), uSun));
    float lit = 0.62 + 0.38 * ndl + vGlow;
    vec3 col = vColor * lit;
    col = mix(col, col * vec3(1.06, 0.76, 0.78), uDusk);
    float nPetalGain = uNight * (0.45 + 0.55 * uNight);
    vec3 nightPetal = vec3(0.92, 0.84, 0.90) + vColor * vec3(1.18, 0.74, 0.88);
    col = mix(col, nightPetal, nPetalGain);
    float fogAmt = smoothstep(18.0, 230.0, vDist);
    col = mix(col, uFog, fogAmt);
    gl_FragColor = vec4(col, vAlpha);
  }
`

const GIRL_SWING_IMG = '/assets/aistudio/her-swing_d0d0a2f0.png'

/** Procedural diagonal twisted braided hemp rope texture */
function createRopeTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas')
  c.width = 64
  c.height = 128
  const g = c.getContext('2d')!
  g.fillStyle = '#7e6346'
  g.fillRect(0, 0, c.width, c.height)
  for (let y = -64; y < 192; y += 16) {
    const grd = g.createLinearGradient(0, y, 64, y + 32)
    grd.addColorStop(0.0, '#4f3a25')
    grd.addColorStop(0.35, '#9d805f')
    grd.addColorStop(0.55, '#b29472')
    grd.addColorStop(0.85, '#6a5239')
    grd.addColorStop(1.0, '#4a3520')
    g.fillStyle = grd
    g.beginPath()
    g.moveTo(0, y)
    g.lineTo(64, y + 26)
    g.lineTo(64, y + 40)
    g.lineTo(0, y + 14)
    g.closePath()
    g.fill()
  }
  const tex = new THREE.CanvasTexture(c)
  tex.colorSpace = THREE.SRGBColorSpace
  tex.wrapS = THREE.RepeatWrapping
  tex.wrapT = THREE.RepeatWrapping
  tex.anisotropy = 4
  return tex
}

/** Procedural rich dark walnut/cedar wood grain texture for the swing plank */
function createDarkWoodTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas')
  c.width = 256
  c.height = 128
  const g = c.getContext('2d')!
  g.fillStyle = '#3b2618'
  g.fillRect(0, 0, 256, 128)
  const R = rng(5182)
  for (let i = 0; i < 95; i++) {
    const y = R() * 128
    const dark = R() < 0.55
    g.strokeStyle = dark
      ? `rgba(22, 12, 6, ${0.18 + R() * 0.28})`
      : `rgba(108, 72, 46, ${0.12 + R() * 0.22})`
    g.lineWidth = 0.8 + R() * 2.4
    g.beginPath()
    const amp = 1.5 + R() * 3.5
    const freq = 0.015 + R() * 0.02
    const phase = R() * Math.PI * 2
    for (let x = 0; x <= 256; x += 8) {
      const py = y + Math.sin(x * freq + phase) * amp
      if (x === 0) g.moveTo(x, py)
      else g.lineTo(x, py)
    }
    g.stroke()
  }
  const tex = new THREE.CanvasTexture(c)
  tex.colorSpace = THREE.SRGBColorSpace
  tex.wrapS = THREE.RepeatWrapping
  tex.wrapT = THREE.RepeatWrapping
  tex.anisotropy = 4
  return tex
}

/** Soft contact shadow map placed on the deepened rustic plank beneath her hips and both palms/wrists */
function createSeatShadowTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas')
  c.width = 256
  c.height = 96
  const g = c.getContext('2d')!

  const drawOval = (cx: number, cy: number, rx: number, ry: number, alpha: number) => {
    g.save()
    g.translate(cx, cy)
    g.scale(rx, ry)
    const grd = g.createRadialGradient(0, 0, 0.08, 0, 0, 1)
    grd.addColorStop(0.0, `rgba(6, 3, 2, ${alpha})`)
    grd.addColorStop(0.5, `rgba(8, 5, 3, ${alpha * 0.48})`)
    grd.addColorStop(1.0, 'rgba(8, 5, 3, 0.0)')
    g.fillStyle = grd
    g.beginPath()
    g.arc(0, 0, 1, 0, Math.PI * 2)
    g.fill()
    g.restore()
  }

  // Broad hips & upper thighs shadow centered on the wooden plank
  drawOval(128, 56, 62, 28, 0.72)
  // Viewer's left hand (her right palm, fingers & wrist)
  drawOval(38, 52, 28, 13, 0.68)
  // Viewer's right hand (her left palm, fingers & wrist)
  drawOval(216, 48, 26, 13, 0.64)

  const tex = new THREE.CanvasTexture(c)
  tex.anisotropy = 4
  return tex
}

/** Procedural wood-grain bump map matching the rustic swing seat plank */
function createWoodBumpTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas')
  c.width = 256
  c.height = 128
  const g = c.getContext('2d')!
  g.fillStyle = '#808080'
  g.fillRect(0, 0, 256, 128)
  const R = rng(5182)
  for (let i = 0; i < 110; i++) {
    const y = R() * 128
    const dark = R() < 0.55
    g.strokeStyle = dark ? `rgba(42, 42, 42, ${0.25 + R() * 0.3})` : `rgba(195, 195, 195, ${0.18 + R() * 0.24})`
    g.lineWidth = 0.8 + R() * 2.2
    g.beginPath()
    const amp = 1.5 + R() * 3.5
    const freq = 0.015 + R() * 0.02
    const phase = R() * Math.PI * 2
    for (let x = 0; x <= 256; x += 8) {
      const py = y + Math.sin(x * freq + phase) * amp
      if (x === 0) g.moveTo(x, py)
      else g.lineTo(x, py)
    }
    g.stroke()
  }
  const tex = new THREE.CanvasTexture(c)
  tex.wrapS = THREE.RepeatWrapping
  tex.wrapT = THREE.RepeatWrapping
  return tex
}

/**
 * Loads the attached girl-on-swing image, removes any solid #000000 JPEG border via
 * edge-connected flood-fill (preserving dark hair & charcoal pants), and simultaneously
 * synthesizes a subtle tangent-space normal map from luminance contours for natural 3D lighting.
 */
function createGirlPlaceholders(): { map: THREE.CanvasTexture; normalMap: THREE.CanvasTexture } {
  const placeholder = document.createElement('canvas')
  placeholder.width = 2
  placeholder.height = 2
  const map = new THREE.CanvasTexture(placeholder)
  map.colorSpace = THREE.SRGBColorSpace
  map.anisotropy = 8

  const nPlaceholder = document.createElement('canvas')
  nPlaceholder.width = 2
  nPlaceholder.height = 2
  const ng0 = nPlaceholder.getContext('2d')!
  ng0.fillStyle = '#8080ff'
  ng0.fillRect(0, 0, 2, 2)
  const normalMap = new THREE.CanvasTexture(nPlaceholder)
  normalMap.anisotropy = 4

  return { map, normalMap }
}

/**
 * Loads the attached girl-on-swing image, removes any solid #000000 JPEG border via
 * edge-connected flood-fill (preserving dark hair & charcoal pants), and simultaneously
 * synthesizes a subtle tangent-space normal map from luminance contours for natural 3D lighting.
 * Allocates brand-new CanvasTexture instances once loaded so WebGL2 immutable texStorage2D
 * (used by three@0.187+) never traps the texture at the 2x2 placeholder dimensions.
 */
function loadCutoutGirlTextures(
  url: string,
  onLoad: (map: THREE.CanvasTexture, normalMap: THREE.CanvasTexture, w: number, h: number) => void
): () => void {
  let cancelled = false
  const img = new Image()
  img.crossOrigin = 'anonymous'
  img.onerror = (err) => {
    console.error(`[SakuraTree] Failed to load girl-on-swing texture from "${url}".`, err)
  }
  img.onload = () => {
    if (cancelled) return
    const w = img.naturalWidth || 631
    const h = img.naturalHeight || 828
    if (w <= 0 || h <= 0) {
      console.error(`[SakuraTree] Loaded girl-on-swing texture "${url}" has invalid dimensions: ${w}x${h}`)
      return
    }
    const c = document.createElement('canvas')
    c.width = w
    c.height = h
    const ctx = c.getContext('2d', { willReadFrequently: true })!
    ctx.drawImage(img, 0, 0, w, h)
    const imgData = ctx.getImageData(0, 0, w, h)
    const d = imgData.data

    let hasAlpha = false
    for (let x = 0; x < w; x += 8) {
      if (d[x * 4 + 3] < 240) { hasAlpha = true; break }
    }

    if (!hasAlpha) {
      const total = w * h
      const bg = new Uint8Array(total)
      const q = new Int32Array(total)
      let head = 0
      let tail = 0
      const push = (idx: number) => {
        if (bg[idx]) return
        const p = idx * 4
        const m = Math.max(d[p], d[p + 1], d[p + 2])
        if (m <= 18) {
          bg[idx] = 1
          q[tail++] = idx
        }
      }
      for (let x = 0; x < w; x++) {
        push(x)
        push((h - 1) * w + x)
      }
      for (let y = 1; y < h - 1; y++) {
        push(y * w)
        push(y * w + w - 1)
      }
      while (head < tail) {
        const cur = q[head++]
        const cx = cur % w
        const cy = (cur - cx) / w
        if (cx > 0) push(cur - 1)
        if (cx < w - 1) push(cur + 1)
        if (cy > 0) push(cur - w)
        if (cy < h - 1) push(cur + w)
      }
      for (let i = 0; i < total; i++) {
        const p = i * 4
        if (bg[i]) {
          d[p + 3] = 0
        } else {
          const x = i % w
          const y = (i - x) / w
          const adjBg =
            (x > 0 && bg[i - 1]) ||
            (x < w - 1 && bg[i + 1]) ||
            (y > 0 && bg[i - w]) ||
            (y < h - 1 && bg[i + w])
          if (adjBg) {
            const m = Math.max(d[p], d[p + 1], d[p + 2])
            if (m < 44) d[p + 3] = Math.max(0, Math.min(255, Math.round(((m - 14) / 30) * 255)))
          }
        }
      }
      ctx.putImageData(imgData, 0, 0)
    }

    // Build subtle tangent-space normal map from smoothed luminance folds (downscaled 2x for soft organic normals)
    const nw = Math.max(64, Math.round(w * 0.5))
    const nh = Math.max(64, Math.round(h * 0.5))
    const sc = document.createElement('canvas')
    sc.width = nw
    sc.height = nh
    const sctx = sc.getContext('2d', { willReadFrequently: true })!
    sctx.drawImage(c, 0, 0, nw, nh)
    const sd = sctx.getImageData(0, 0, nw, nh).data
    const lumAt = (x: number, y: number) => {
      const cx = Math.max(0, Math.min(nw - 1, x))
      const cy = Math.max(0, Math.min(nh - 1, y))
      const idx = (cy * nw + cx) * 4
      if (sd[idx + 3] < 40) return 0.5
      return (sd[idx] * 0.299 + sd[idx + 1] * 0.587 + sd[idx + 2] * 0.114) / 255
    }
    const nc = document.createElement('canvas')
    nc.width = nw
    nc.height = nh
    const nctx = nc.getContext('2d')!
    const nImg = nctx.createImageData(nw, nh)
    const nd = nImg.data
    const strength = 1.65
    for (let y = 0; y < nh; y++) {
      for (let x = 0; x < nw; x++) {
        const dx = (lumAt(x + 1, y) - lumAt(x - 1, y)) * strength
        const dy = (lumAt(x, y + 1) - lumAt(x, y - 1)) * strength
        const nx = -dx
        const ny = dy
        const nz = 1.0
        const inv = 1.0 / Math.hypot(nx, ny, nz)
        const p = (y * nw + x) * 4
        nd[p] = Math.round((nx * inv * 0.5 + 0.5) * 255)
        nd[p + 1] = Math.round((ny * inv * 0.5 + 0.5) * 255)
        nd[p + 2] = Math.round((nz * inv * 0.5 + 0.5) * 255)
        nd[p + 3] = 255
      }
    }
    nctx.putImageData(nImg, 0, 0)

    const map = new THREE.CanvasTexture(c)
    map.colorSpace = THREE.SRGBColorSpace
    map.anisotropy = 8
    map.minFilter = THREE.LinearMipmapLinearFilter
    map.magFilter = THREE.LinearFilter
    map.generateMipmaps = true
    map.flipY = true
    map.needsUpdate = true

    const normalMap = new THREE.CanvasTexture(nc)
    normalMap.anisotropy = 4
    normalMap.minFilter = THREE.LinearMipmapLinearFilter
    normalMap.magFilter = THREE.LinearFilter
    normalMap.generateMipmaps = true
    normalMap.flipY = true
    normalMap.needsUpdate = true

    onLoad(map, normalMap, w, h)
  }
  img.src = url
  return () => {
    cancelled = true
  }
}

/**
 * Centerpiece hyper-realistic Japanese Yoshino cherry blossom (sakura) tree:
 * - Multi-level gnarled skeleton: flared buttress trunk + forked surface roots + 8 asymmetrical
 *   primary boughs + secondary branches + tertiary branchlets + fine dark outer twigs.
 * - Deeply furrowed matte cherry bark PBR maps with horizontal lenticels & base moss/AO.
 * - Airy, lacy canopy built from 4 distinct 5-petal blossom spray variants positioned strictly
 *   along outer branchlets/twigs — leaving open interior windows showing dark branching structure.
 * - Subtle backlit translucency, tier-based blush/rose shading, matching animated dappled shadows,
 *   irregular fallen pink petal carpet, non-uniform breeze sway, and curved drifting petals.
 */
export default function SakuraTree({ quality = 'high' }: { quality?: string }) {
  const counts = QUALITY_COUNTS[quality] || QUALITY_COUNTS.high
  const groundY = useMemo(() => heightAt(SAKURA_X, SAKURA_Z), [])

  const assets = useMemo(() => {
    const R = rng(2028)

    // ------------------------------------------------------------------ 1. Furrowed lenticel bark PBR & 5-level branching skeleton
    const barkTex = createCherryBarkTextures()
    const buf: BranchBuf = { pos: [], norm: [], uv: [], flex: [], moss: [], baseAO: [], idx: [] }
    const twigAnchors: TwigAnchor[] = []

    const rootDefs = [
      { ang: 0.14, len: 2.75, r0: 0.29, bend: 0.38 },
      { ang: 1.05, len: 2.3, r0: 0.23, bend: -0.26 },
      { ang: 1.98, len: 2.55, r0: 0.26, bend: 0.34 },
      { ang: 2.86, len: 2.9, r0: 0.31, bend: -0.35 },
      { ang: 3.74, len: 2.25, r0: 0.24, bend: 0.28 },
      { ang: 4.62, len: 2.55, r0: 0.27, bend: -0.3 },
      { ang: 5.52, len: 2.35, r0: 0.24, bend: 0.24 },
    ]
    const rootAngles = rootDefs.map((d) => d.ang)

    // Main curved gnarled S-trunk with buttress lobes flowing directly into the 7 surface roots
    const trunkPts = [
      new THREE.Vector3(0.0, -0.48, 0.0),
      new THREE.Vector3(0.18, 0.65, 0.06),
      new THREE.Vector3(0.68, 1.75, -0.1),
      new THREE.Vector3(0.72, 2.75, -0.14),
      new THREE.Vector3(0.28, 3.7, -0.02),
      new THREE.Vector3(-0.34, 4.7, 0.12),
      new THREE.Vector3(-0.56, 5.7, 0.04),
    ]
    appendBranch(trunkPts, 0.56, 0.21, 34, 20, 0.0, 0.16, 0.12, 1, 0.88, buf, 0.65, rootAngles)

    // Flared surface roots + forked secondary surface toes grounded into heightAt()
    rootDefs.forEach((rd, ri) => {
      const ca = Math.cos(rd.ang), sa = Math.sin(rd.ang)
      const px = -sa, pz = ca
      const pts: THREE.Vector3[] = []
      for (let k = 0; k <= 5; k++) {
        const u = k / 5
        const dist = 0.22 + u * rd.len
        const rx = ca * dist + px * Math.sin(u * Math.PI * 1.15) * rd.bend
        const rz = sa * dist + pz * Math.sin(u * Math.PI * 1.15) * rd.bend
        const terrainLocalY = heightAt(SAKURA_X + rx, SAKURA_Z + rz) - groundY
        const arch = k === 0 ? 0.52 : k === 1 ? 0.26 : k === 2 ? 0.09 : k === 3 ? 0.0 : k === 4 ? -0.07 : -0.2
        pts.push(new THREE.Vector3(rx, terrainLocalY + arch, rz))
      }
      const rCurve = appendBranch(pts, rd.r0, 0.048, 12, 9, 0.0, 0.0, 0.13, 20 + ri * 7, 1.0, buf)

      // Small secondary forked surface toe gripping the soil mound
      if (ri % 2 === 0) {
        const fp0 = rCurve.getPointAt(0.45)
        const forkAng = rd.ang + (ri % 4 === 0 ? 0.42 : -0.42)
        const fLen = 0.95 + R() * 0.45
        const fp1x = fp0.x + Math.cos(forkAng) * fLen * 0.55
        const fp1z = fp0.z + Math.sin(forkAng) * fLen * 0.55
        const fp2x = fp0.x + Math.cos(forkAng) * fLen
        const fp2z = fp0.z + Math.sin(forkAng) * fLen
        const fp1 = new THREE.Vector3(fp1x, heightAt(SAKURA_X + fp1x, SAKURA_Z + fp1z) - groundY + 0.04, fp1z)
        const fp2 = new THREE.Vector3(fp2x, heightAt(SAKURA_X + fp2x, SAKURA_Z + fp2z) - groundY - 0.16, fp2z)
        appendBranch([fp0, fp1, fp2], rd.r0 * 0.45, 0.032, 6, 6, 0.0, 0.0, 0.1, 70 + ri * 5, 1.0, buf)
      }
    })

    // 8 Asymmetrical primary boughs forming the graceful layered horizontal sakura silhouette
    interface BoughDef {
      pts: THREE.Vector3[]
      r0: number
      r1: number
      f0: number
      f1: number
      secCount: number
    }
    const boughs: BoughDef[] = [
      // Hero long sweeping horizontal bough arching softly rightward (+X) across the valley bend
      {
        pts: [
          new THREE.Vector3(0.58, 2.95, -0.09),
          new THREE.Vector3(2.2, 3.72, 0.25),
          new THREE.Vector3(4.1, 4.25, 0.62),
          new THREE.Vector3(6.1, 4.48, 0.42),
          new THREE.Vector3(7.65, 4.22, 0.12),
        ],
        r0: 0.24, r1: 0.045, f0: 0.11, f1: 0.72, secCount: 7,
      },
      // Low leaning counter-bough sweeping left-forward (-X, +Z)
      {
        pts: [
          new THREE.Vector3(0.46, 3.25, -0.02),
          new THREE.Vector3(-1.35, 3.95, 0.92),
          new THREE.Vector3(-3.35, 4.38, 1.65),
          new THREE.Vector3(-5.35, 4.18, 2.08),
        ],
        r0: 0.22, r1: 0.042, f0: 0.12, f1: 0.74, secCount: 6,
      },
      // Mid-left wide bough creating classic asymmetric profile
      {
        pts: [
          new THREE.Vector3(-0.08, 4.2, 0.08),
          new THREE.Vector3(-2.15, 5.28, -0.28),
          new THREE.Vector3(-4.55, 6.08, -0.78),
          new THREE.Vector3(-6.65, 6.38, -0.52),
        ],
        r0: 0.21, r1: 0.038, f0: 0.15, f1: 0.78, secCount: 7,
      },
      // Upper right sweeping arch
      {
        pts: [
          new THREE.Vector3(0.0, 4.35, 0.04),
          new THREE.Vector3(1.82, 5.65, -0.45),
          new THREE.Vector3(3.88, 6.68, -0.96),
          new THREE.Vector3(5.68, 6.95, -0.76),
        ],
        r0: 0.2, r1: 0.036, f0: 0.16, f1: 0.8, secCount: 6,
      },
      // Tallest graceful crown leader
      {
        pts: [
          new THREE.Vector3(-0.5, 5.42, 0.04),
          new THREE.Vector3(-1.55, 7.05, 0.18),
          new THREE.Vector3(-2.45, 8.55, 0.04),
          new THREE.Vector3(-1.1, 9.65, -0.16),
        ],
        r0: 0.18, r1: 0.035, f0: 0.16, f1: 0.84, secCount: 6,
      },
      // Crown right shoulder for full organic 3D volume
      {
        pts: [
          new THREE.Vector3(-0.34, 5.28, 0.04),
          new THREE.Vector3(0.92, 6.92, 0.62),
          new THREE.Vector3(2.28, 8.15, 0.92),
          new THREE.Vector3(3.52, 8.55, 0.58),
        ],
        r0: 0.16, r1: 0.032, f0: 0.16, f1: 0.84, secCount: 5,
      },
      // Rear depth bough (360° silhouette completeness)
      {
        pts: [
          new THREE.Vector3(0.28, 3.68, -0.06),
          new THREE.Vector3(0.18, 4.82, -2.05),
          new THREE.Vector3(-0.85, 5.65, -3.95),
          new THREE.Vector3(-1.92, 5.78, -5.25),
        ],
        r0: 0.19, r1: 0.036, f0: 0.13, f1: 0.78, secCount: 5,
      },
      // Secondary forward-right delicate limb bridging mid layers
      {
        pts: [
          new THREE.Vector3(-0.2, 4.78, 0.1),
          new THREE.Vector3(0.85, 5.45, 1.95),
          new THREE.Vector3(1.95, 5.88, 3.55),
          new THREE.Vector3(2.65, 5.75, 4.55),
        ],
        r0: 0.15, r1: 0.032, f0: 0.15, f1: 0.8, secCount: 5,
      },
    ]

    const tmpP = new THREE.Vector3()
    const tmpT = new THREE.Vector3()
    const tmpUp = new THREE.Vector3(0, 1, 0)
    const tmpSide = new THREE.Vector3()

    const pushAnchor = (pos: THREE.Vector3, dir: THREE.Vector3, radius: number, flex: number) => {
      const shadeBias = THREE.MathUtils.clamp((pos.y - 3.3) / 6.3 + (-pos.x / 16) * 0.22, 0.06, 1.0)
      twigAnchors.push({ pos, dir, radius, flex, shadeBias, phase: R() * Math.PI * 2 })
    }

    let swingCurve: THREE.CatmullRomCurve3 | null = null
    let swingR0 = 0.24
    let swingR1 = 0.045

    boughs.forEach((b, bi) => {
      const bCurve = appendBranch(b.pts, b.r0, b.r1, 20, 10, b.f0, b.f1, 0.095, 40 + bi * 13, 0.22, buf)
      if (bi === 0) {
        swingCurve = bCurve
        swingR0 = b.r0
        swingR1 = b.r1
      }

      // Level-3 Secondary Branches
      for (let s = 0; s < b.secCount; s++) {
        const u = 0.25 + (s / Math.max(1, b.secCount - 1)) * 0.7 + (R() - 0.5) * 0.06
        const clampedU = THREE.MathUtils.clamp(u, 0.22, 0.96)
        bCurve.getPointAt(clampedU, tmpP)
        bCurve.getTangentAt(clampedU, tmpT).normalize()

        tmpSide.crossVectors(tmpT, tmpUp)
        if (tmpSide.lengthSq() < 0.01) tmpSide.set(1, 0, 0)
        tmpSide.normalize()

        const sideSign = s % 2 === 0 ? 1 : -1
        const secLen = 1.45 + R() * 1.4
        const baseFlex = THREE.MathUtils.lerp(b.f0, b.f1, clampedU)
        const secEndFlex = Math.min(0.92, baseFlex + 0.2)
        const dir = tmpSide.clone().multiplyScalar(sideSign * (0.62 + R() * 0.45))
          .addScaledVector(tmpT, 0.58 + R() * 0.35)
          .add(new THREE.Vector3(0, 0.26 + R() * 0.42, 0))
          .normalize()

        const sp0 = tmpP.clone()
        const sp1 = sp0.clone().addScaledVector(dir, secLen * 0.46).add(new THREE.Vector3(0, 0.28 + (R() - 0.5) * 0.14, 0))
        const sp2 = sp0.clone().addScaledVector(dir, secLen).add(new THREE.Vector3(0, 0.06 - R() * 0.36, 0))
        const sr0 = THREE.MathUtils.lerp(b.r0, b.r1, clampedU) * 0.62
        const sCurve = appendBranch([sp0, sp1, sp2], sr0, 0.02, 8, 6, baseFlex, secEndFlex, 0.08, 100 + bi * 21 + s * 3, 0.06, buf)

        // Additional outer secondary-branch anchors for fuller layered foliage while keeping lower forks open
        pushAnchor(sCurve.getPointAt(0.68).clone(), dir.clone(), 0.38 + R() * 0.16, THREE.MathUtils.lerp(baseFlex, secEndFlex, 0.68))
        pushAnchor(sp2.clone(), dir.clone(), 0.42 + R() * 0.18, secEndFlex)

        // Level-4 Tertiary Branchlets
        const tertCount = 3
        for (let tr = 0; tr < tertCount; tr++) {
          const tu = 0.36 + (tr / tertCount) * 0.6 + (R() - 0.5) * 0.08
          const tp0 = sCurve.getPointAt(THREE.MathUtils.clamp(tu, 0.3, 0.98))
          const tDir = dir.clone()
            .add(new THREE.Vector3((R() - 0.5) * 1.3, 0.18 + R() * 0.48, (R() - 0.5) * 1.3))
            .normalize()
          const tLen = 0.72 + R() * 0.72
          const tp1 = tp0.clone().addScaledVector(tDir, tLen * 0.52).add(new THREE.Vector3(0, 0.14, 0))
          const tp2 = tp0.clone().addScaledVector(tDir, tLen).add(new THREE.Vector3(0, -0.04 - R() * 0.24, 0))
          const tFlex = THREE.MathUtils.lerp(baseFlex, secEndFlex, tu)
          const tCurve = appendBranch([tp0, tp1, tp2], 0.022, 0.009, 5, 4, tFlex, 0.96, 0.055, 250 + bi * 47 + s * 11 + tr, 0, buf)

          // Blossom anchors tightly hug outer tertiary segment tips
          pushAnchor(tp2.clone(), tDir.clone(), 0.36 + R() * 0.16, 0.96)

          // Level-5 Fine Dark Outer Twigs fanning outward for feathery lacy edges!
          const fineCount = 2
          for (let fw = 0; fw < fineCount; fw++) {
            const fu = 0.52 + fw * 0.42 + (R() - 0.5) * 0.08
            const fp0 = tCurve.getPointAt(THREE.MathUtils.clamp(fu, 0.42, 0.99))
            const fDir = tDir.clone()
              .add(new THREE.Vector3((R() - 0.5) * 1.35, 0.14 + R() * 0.42, (R() - 0.5) * 1.35))
              .normalize()
            const fLen = 0.42 + R() * 0.42
            const fp1 = fp0.clone().addScaledVector(fDir, fLen * 0.55).add(new THREE.Vector3(0, 0.08, 0))
            const fp2 = fp0.clone().addScaledVector(fDir, fLen).add(new THREE.Vector3(0, -0.04 - R() * 0.18, 0))
            appendBranch([fp0, fp1, fp2], 0.011, 0.0045, 3, 4, 0.9, 1.0, 0.03, 500 + bi * 61 + s * 17 + tr * 5 + fw, 0, buf)

            pushAnchor(fp1.clone(), fDir.clone(), 0.28 + R() * 0.12, 0.94)
            pushAnchor(fp2.clone(), fDir.clone(), 0.38 + R() * 0.18, 1.0)
          }
        }
      }

      const tip = b.pts[b.pts.length - 1]
      const tipDir = b.pts[b.pts.length - 1].clone().sub(b.pts[b.pts.length - 2]).normalize()
      pushAnchor(tip.clone(), tipDir, 0.46, 0.98)
    })

    const trunkGeo = new THREE.BufferGeometry()
    trunkGeo.setAttribute('position', new THREE.Float32BufferAttribute(buf.pos, 3))
    trunkGeo.setAttribute('normal', new THREE.Float32BufferAttribute(buf.norm, 3))
    trunkGeo.setAttribute('uv', new THREE.Float32BufferAttribute(buf.uv, 2))
    trunkGeo.setAttribute('aFlex', new THREE.Float32BufferAttribute(buf.flex, 1))
    trunkGeo.setAttribute('aMoss', new THREE.Float32BufferAttribute(buf.moss, 1))
    trunkGeo.setAttribute('aBaseAO', new THREE.Float32BufferAttribute(buf.baseAO, 1))
    trunkGeo.setIndex(buf.idx)

    const trunkMat = new THREE.MeshStandardMaterial({
      map: barkTex.map,
      normalMap: barkTex.normalMap,
      normalScale: new THREE.Vector2(1.9, 1.9),
      roughnessMap: barkTex.roughnessMap,
      roughness: 1.0,
      metalness: 0.0,
    })
    trunkMat.customProgramCacheKey = () => 'sakura-bark-v2'
    trunkMat.onBeforeCompile = (shader) => {
      shader.uniforms.uSakuraTime = windUniforms.uTime
      shader.vertexShader = `attribute float aFlex;\nattribute float aMoss;\nattribute float aBaseAO;\nvarying float vMoss;\nvarying float vBaseAO;\n${SWAY_GLSL}\n` + shader.vertexShader
      shader.vertexShader = shader.vertexShader.replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>\nvMoss = aMoss;\nvBaseAO = aBaseAO;\ntransformed += sakuraSway(uSakuraTime, aFlex, 0.0);`
      )
      shader.fragmentShader = 'varying float vMoss;\nvarying float vBaseAO;\n' + shader.fragmentShader
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        vec3 mossCol = vec3(0.055, 0.098, 0.022);
        diffuseColor.rgb = mix(diffuseColor.rgb, mossCol, vMoss * 0.56);
        diffuseColor.rgb *= vBaseAO;`
      )
    }

    // ------------------------------------------------------------------ 2. Grounding mound, mossy root stones & dappled contact shadow
    const moundGeo = new THREE.PlaneGeometry(7.2, 7.2, 24, 24)
    moundGeo.rotateX(-Math.PI / 2)
    const mp = moundGeo.attributes.position
    const mCol = new Float32Array(mp.count * 3)
    const cSoil = new THREE.Color('#271d14'), cMoss = new THREE.Color('#2b3e1b'), tmpC = new THREE.Color()
    for (let i = 0; i < mp.count; i++) {
      const mx = mp.getX(i), mz = mp.getZ(i)
      const dist = Math.hypot(mx, mz)
      const t = Math.min(1, dist / 3.4)
      const localTerrain = heightAt(SAKURA_X + mx, SAKURA_Z + mz) - groundY
      const rise = Math.pow(1 - t, 2.2) * 0.22 - THREE.MathUtils.smoothstep(t, 0.72, 1.0) * 0.18
      mp.setY(i, localTerrain + rise)
      tmpC.copy(cSoil).lerp(cMoss, THREE.MathUtils.smoothstep(t, 0.14, 0.8) * 0.82 + vnoise2(mx * 2.1, mz * 2.1) * 0.18)
      tmpC.toArray(mCol, i * 3)
    }
    moundGeo.setAttribute('color', new THREE.BufferAttribute(mCol, 3))
    moundGeo.computeVertexNormals()
    const moundMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.96, metalness: 0 })

    // Mossy stones tucked naturally between the flared buttress roots
    const stoneBase = new THREE.DodecahedronGeometry(0.28, 1)
    const sp = stoneBase.attributes.position
    for (let i = 0; i < sp.count; i++) {
      const sx = sp.getX(i), sy = sp.getY(i), sz = sp.getZ(i)
      const n = 0.8 + vnoise2(sx * 4.5 + 3, sz * 4.5 + sy * 2) * 0.38
      sp.setXYZ(i, sx * n, sy * n * 0.58, sz * n)
    }
    stoneBase.computeVertexNormals()
    const stoneMat = new THREE.MeshStandardMaterial({ color: '#6b675f', roughness: 0.9, metalness: 0 })
    const stoneCount = 11
    const stoneMesh = new THREE.InstancedMesh(stoneBase, stoneMat, stoneCount)
    stoneMesh.castShadow = true
    stoneMesh.receiveShadow = true
    const dummy = new THREE.Object3D()
    for (let i = 0; i < stoneCount; i++) {
      const ang = i * 0.57 + 0.38 + (R() - 0.5) * 0.25
      const rad = 1.05 + R() * 1.65
      const sx = Math.cos(ang) * rad, sz = Math.sin(ang) * rad
      const sy = heightAt(SAKURA_X + sx, SAKURA_Z + sz) - groundY
      dummy.position.set(sx, sy + 0.035, sz)
      dummy.rotation.set((R() - 0.5) * 0.36, R() * Math.PI * 2, (R() - 0.5) * 0.36)
      dummy.scale.set(0.8 + R() * 0.95, 0.65 + R() * 0.6, 0.8 + R() * 0.85)
      dummy.updateMatrix()
      stoneMesh.setMatrixAt(i, dummy.matrix)
      stoneMesh.setColorAt(i, new THREE.Color().setRGB(0.36 + R() * 0.14, 0.39 + R() * 0.14, 0.29 + R() * 0.1))
    }
    stoneMesh.instanceMatrix.needsUpdate = true
    if (stoneMesh.instanceColor) stoneMesh.instanceColor.needsUpdate = true
    stoneMesh.computeBoundingSphere()

    // Soft lacy dappled contact shadow decal conforming to ground beneath the tree
    const shadowTex = createDappledGroundShadowTexture()
    const shadowGeo = new THREE.PlaneGeometry(18.5, 17.5, 16, 16)
    shadowGeo.rotateX(-Math.PI / 2)
    shadowGeo.translate(0.9, 0, 1.1)
    const shp = shadowGeo.attributes.position
    for (let i = 0; i < shp.count; i++) {
      const wx = SAKURA_X + shp.getX(i), wz = SAKURA_Z + shp.getZ(i)
      shp.setY(i, heightAt(wx, wz) - groundY + 0.018)
    }
    shadowGeo.computeVertexNormals()
    const shadowMat = new THREE.MeshBasicMaterial({
      map: shadowTex,
      transparent: true,
      depthWrite: false,
      opacity: 0.72,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    })

    // ------------------------------------------------------------------ 3. Airy, multi-variant 5-petal blossom sprig canopy
    const sprayTex = createBlossomSprayAtlas()
    const sprayGeo = createDelicateSprigGeometry(0.56)
    const sprayCount = counts.sprays
    const flexArr = new Float32Array(sprayCount)
    const phaseArr = new Float32Array(sprayCount)
    const uvRectArr = new Float32Array(sprayCount * 4)

    const blossomMat = new THREE.MeshStandardMaterial({
      map: sprayTex,
      alphaTest: 0.32,
      side: THREE.DoubleSide,
      roughness: 0.84,
      metalness: 0.0,
    })
    blossomMat.customProgramCacheKey = () => 'sakura-blossom-v2'
    blossomMat.onBeforeCompile = (shader) => {
      shader.uniforms.uSakuraTime = windUniforms.uTime
      shader.uniforms.uSakuraSun = { value: SUN }
      shader.uniforms.uDusk = tod.uDusk
      shader.uniforms.uNight = tod.uNight
      shader.vertexShader =
        `attribute float aFlex;\nattribute float aPhase;\nattribute vec4 aUvRect;\nvarying vec2 vSprayUv;\nvarying vec3 vWorldPosS;\nvarying float vTipLight;\n${SWAY_GLSL}\n` +
        shader.vertexShader
      shader.vertexShader = shader.vertexShader.replace(
        '#include <uv_vertex>',
        `#include <uv_vertex>\nvSprayUv = aUvRect.xy + uv * aUvRect.zw;`
      )
      shader.vertexShader = shader.vertexShader.replace(
        '#include <project_vertex>',
        `vec4 mvPosition = vec4( transformed, 1.0 );
        #ifdef USE_INSTANCING
          mvPosition = instanceMatrix * mvPosition;
        #endif
        float microFlutter = sin(uSakuraTime * 2.25 + aPhase * 3.1 + mvPosition.x * 1.15) * 0.028 * aFlex;
        mvPosition.xyz += sakuraSway(uSakuraTime, aFlex, aPhase) + vec3(microFlutter, microFlutter * 0.4, -microFlutter * 0.48);
        vWorldPosS = (modelMatrix * mvPosition).xyz;
        vTipLight = clamp((mvPosition.y - 3.4) / 6.3, 0.0, 1.0);
        mvPosition = modelViewMatrix * mvPosition;
        gl_Position = projectionMatrix * mvPosition;`
      )
      shader.fragmentShader =
        'uniform vec3 uSakuraSun;\nuniform float uDusk;\nuniform float uNight;\nvarying vec2 vSprayUv;\nvarying vec3 vWorldPosS;\nvarying float vTipLight;\n' +
        shader.fragmentShader
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <map_fragment>',
        `#ifdef USE_MAP
          vec4 sampledDiffuseColor = texture2D( map, vSprayUv );
          diffuseColor *= sampledDiffuseColor;
        #endif`
      )
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(1.04, 0.76, 0.8), uDusk * 0.65);
        diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(0.92, 0.86, 0.96), uNight * 0.35);`
      )
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
        vec3 sView = normalize(cameraPosition - vWorldPosS);
        float backLit = pow(max(dot(sView, -uSakuraSun), 0.0), 2.5);
        float rimWrap = 0.24 + 0.76 * vTipLight;
        float sss = backLit * rimWrap;
        vec3 sssCol = mix(vec3(1.0, 0.76, 0.78), vec3(1.0, 0.54, 0.48), uDusk);
        totalEmissiveRadiance += diffuseColor.rgb * sssCol * sss * 0.52 * (1.0 - uNight);
        // Very soft sunlit petal translucency even away from direct view-sun alignment
        totalEmissiveRadiance += diffuseColor.rgb * vec3(0.95, 0.8, 0.85) * 0.075 * rimWrap * (1.0 - uNight);
        // Subtle nocturnal self-illumination keeping blossoms vivid pink & blush-white after NightGrade
        float nBlossomGain = uNight * (0.45 + 0.55 * uNight);
        totalEmissiveRadiance += (vec3(0.90, 0.86, 0.90) + diffuseColor.rgb * vec3(1.18, 0.78, 0.90) * (0.68 + 0.38 * vTipLight)) * nBlossomGain;`
      )
    }

    // Matching animated dappled depth material sampling the EXACT same per-instance atlas quadrant!
    const blossomDepthMat = new THREE.MeshDepthMaterial({
      depthPacking: THREE.RGBADepthPacking,
      map: sprayTex,
      alphaTest: 0.32,
      side: THREE.DoubleSide,
    })
    blossomDepthMat.customProgramCacheKey = () => 'sakura-blossom-depth-v2'
    blossomDepthMat.onBeforeCompile = (shader) => {
      shader.uniforms.uSakuraTime = windUniforms.uTime
      shader.vertexShader =
        `attribute float aFlex;\nattribute float aPhase;\nattribute vec4 aUvRect;\nvarying vec2 vSprayUv;\n${SWAY_GLSL}\n` +
        shader.vertexShader
      shader.vertexShader = shader.vertexShader.replace(
        '#include <uv_vertex>',
        `#include <uv_vertex>\nvSprayUv = aUvRect.xy + uv * aUvRect.zw;`
      )
      shader.vertexShader = shader.vertexShader.replace(
        '#include <project_vertex>',
        `vec4 mvPosition = vec4( transformed, 1.0 );
        #ifdef USE_INSTANCING
          mvPosition = instanceMatrix * mvPosition;
        #endif
        float microFlutter = sin(uSakuraTime * 2.25 + aPhase * 3.1 + mvPosition.x * 1.15) * 0.028 * aFlex;
        mvPosition.xyz += sakuraSway(uSakuraTime, aFlex, aPhase) + vec3(microFlutter, microFlutter * 0.4, -microFlutter * 0.48);
        mvPosition = modelViewMatrix * mvPosition;
        gl_Position = projectionMatrix * mvPosition;`
      )
      shader.fragmentShader = 'varying vec2 vSprayUv;\n' + shader.fragmentShader
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <map_fragment>',
        `#ifdef USE_MAP
          vec4 sampledDiffuseColor = texture2D( map, vSprayUv );
          diffuseColor *= sampledDiffuseColor;
        #endif`
      )
    }

    const blossomMesh = new THREE.InstancedMesh(sprayGeo, blossomMat, sprayCount)
    blossomMesh.customDepthMaterial = blossomDepthMat
    blossomMesh.castShadow = true
    blossomMesh.receiveShadow = true

    const blossomPalette = [
      new THREE.Color('#fff8fb'), // luminous blush-white sunlit crown tips
      new THREE.Color('#fee8f0'), // delicate pale sakura pink
      new THREE.Color('#f7c6d8'), // soft pastel cherry blossom pink
      new THREE.Color('#eda4bf'), // gentle rose mid-tier
      new THREE.Color('#d486a4'), // shaded dusty-rose underside
      new THREE.Color('#c07190'), // deep inner shadowed rose
    ]
    // 2×2 atlas quadrant UV rects [uOff, vOff, uScale, vScale]
    const UV_QUADS: [number, number, number, number][] = [
      [0.0, 0.5, 0.5, 0.5],
      [0.5, 0.5, 0.5, 0.5],
      [0.0, 0.0, 0.5, 0.5],
      [0.5, 0.0, 0.5, 0.5],
    ]

    for (let i = 0; i < sprayCount; i++) {
      const anchor = twigAnchors[Math.floor(R() * twigAnchors.length)]
      const u = R() * Math.PI * 2
      const cosP = R() * 2 - 1
      const sinP = Math.sqrt(Math.max(0, 1 - cosP * cosP))
      const rad = Math.pow(R(), 0.65) * anchor.radius
      const ox = anchor.pos.x + Math.cos(u) * sinP * rad * 1.12
      const oy = anchor.pos.y + cosP * rad * (cosP < 0 ? 0.5 : 0.72)
      const oz = anchor.pos.z + Math.sin(u) * sinP * rad * 1.08

      dummy.position.set(ox, oy, oz)
      dummy.rotation.set(
        (R() - 0.5) * 1.35,
        R() * Math.PI * 2,
        (R() - 0.5) * 1.35
      )
      // Lush varied sprig scales (0.72–1.34 × 0.56m) — fuller along twigs without turning into blobs
      const sc = 0.72 + R() * 0.62
      dummy.scale.set(sc, sc * (0.86 + R() * 0.28), sc)
      dummy.updateMatrix()
      blossomMesh.setMatrixAt(i, dummy.matrix)

      // Natural tier shading: creamy pale blush on upper/sunlit exterior, deeper dusty rose underneath
      const heightShade = THREE.MathUtils.clamp((oy - 3.3) / 6.3, 0, 1)
      const sunFace = THREE.MathUtils.clamp((-ox + 3.5) / 12.0, 0, 1)
      const localUnder = cosP < -0.25 ? -0.18 : 0.05
      const lightVal = THREE.MathUtils.clamp(heightShade * 0.5 + anchor.shadeBias * 0.24 + sunFace * 0.2 + localUnder + (R() - 0.5) * 0.22, 0, 0.999)
      const palIdx = Math.min(blossomPalette.length - 1, Math.floor((1 - lightVal) * blossomPalette.length))
      blossomMesh.setColorAt(i, blossomPalette[palIdx].clone().multiplyScalar(0.93 + R() * 0.12))

      const q = UV_QUADS[Math.floor(R() * UV_QUADS.length)]
      uvRectArr[i * 4] = q[0]
      uvRectArr[i * 4 + 1] = q[1]
      uvRectArr[i * 4 + 2] = q[2]
      uvRectArr[i * 4 + 3] = q[3]
      flexArr[i] = anchor.flex
      phaseArr[i] = anchor.phase + (R() - 0.5) * 0.8
    }
    sprayGeo.setAttribute('aFlex', new THREE.InstancedBufferAttribute(flexArr, 1))
    sprayGeo.setAttribute('aPhase', new THREE.InstancedBufferAttribute(phaseArr, 1))
    sprayGeo.setAttribute('aUvRect', new THREE.InstancedBufferAttribute(uvRectArr, 4))
    blossomMesh.instanceMatrix.needsUpdate = true
    if (blossomMesh.instanceColor) blossomMesh.instanceColor.needsUpdate = true
    blossomMesh.computeBoundingSphere()

    // Dedicated delicate serrated green/bronze-green cherry foliage sprigs mixed subtly inside canopy
    const leafTex = createSerratedLeafSprayTexture()
    const leafGeo = createDelicateSprigGeometry(0.46)
    const leafCount = counts.leaves
    const leafFlexArr = new Float32Array(leafCount)
    const leafPhaseArr = new Float32Array(leafCount)
    const leafMat = new THREE.MeshStandardMaterial({
      map: leafTex,
      alphaTest: 0.34,
      side: THREE.DoubleSide,
      roughness: 0.74,
      metalness: 0.0,
    })
    leafMat.customProgramCacheKey = () => 'sakura-leaves-v1'
    leafMat.onBeforeCompile = (shader) => {
      shader.uniforms.uSakuraTime = windUniforms.uTime
      shader.uniforms.uSakuraSun = { value: SUN }
      shader.uniforms.uDusk = tod.uDusk
      shader.uniforms.uNight = tod.uNight
      shader.vertexShader =
        `attribute float aFlex;\nattribute float aPhase;\nvarying vec3 vWorldPosL;\nvarying float vTipLightL;\n${SWAY_GLSL}\n` +
        shader.vertexShader
      shader.vertexShader = shader.vertexShader.replace(
        '#include <project_vertex>',
        `vec4 mvPosition = vec4( transformed, 1.0 );
        #ifdef USE_INSTANCING
          mvPosition = instanceMatrix * mvPosition;
        #endif
        float microFlutter = sin(uSakuraTime * 2.4 + aPhase * 3.3 + mvPosition.z * 1.2) * 0.026 * aFlex;
        mvPosition.xyz += sakuraSway(uSakuraTime, aFlex, aPhase) + vec3(microFlutter, microFlutter * 0.35, -microFlutter * 0.45);
        vWorldPosL = (modelMatrix * mvPosition).xyz;
        vTipLightL = clamp((mvPosition.y - 3.3) / 6.3, 0.0, 1.0);
        mvPosition = modelViewMatrix * mvPosition;
        gl_Position = projectionMatrix * mvPosition;`
      )
      shader.fragmentShader =
        'uniform vec3 uSakuraSun;\nuniform float uDusk;\nuniform float uNight;\nvarying vec3 vWorldPosL;\nvarying float vTipLightL;\n' +
        shader.fragmentShader
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(0.95, 0.78, 0.68), uDusk * 0.55);
        diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(0.78, 0.84, 0.88), uNight * 0.45);`
      )
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
        vec3 lView = normalize(cameraPosition - vWorldPosL);
        float lsss = pow(max(dot(lView, -uSakuraSun), 0.0), 2.4) * (0.28 + 0.72 * vTipLightL);
        totalEmissiveRadiance += diffuseColor.rgb * vec3(0.85, 1.0, 0.46) * lsss * 0.38 * (1.0 - uNight);
        float nLeafGain = uNight * (0.45 + 0.55 * uNight);
        totalEmissiveRadiance += (vec3(0.72, 0.78, 0.72) + diffuseColor.rgb * vec3(0.55, 0.78, 0.42) * (0.65 + 0.35 * vTipLightL)) * nLeafGain;`
      )
    }

    const leafDepthMat = new THREE.MeshDepthMaterial({
      depthPacking: THREE.RGBADepthPacking,
      map: leafTex,
      alphaTest: 0.34,
      side: THREE.DoubleSide,
    })
    leafDepthMat.customProgramCacheKey = () => 'sakura-leaves-depth-v1'
    leafDepthMat.onBeforeCompile = (shader) => {
      shader.uniforms.uSakuraTime = windUniforms.uTime
      shader.vertexShader = `attribute float aFlex;\nattribute float aPhase;\n${SWAY_GLSL}\n` + shader.vertexShader
      shader.vertexShader = shader.vertexShader.replace(
        '#include <project_vertex>',
        `vec4 mvPosition = vec4( transformed, 1.0 );
        #ifdef USE_INSTANCING
          mvPosition = instanceMatrix * mvPosition;
        #endif
        float microFlutter = sin(uSakuraTime * 2.4 + aPhase * 3.3 + mvPosition.z * 1.2) * 0.026 * aFlex;
        mvPosition.xyz += sakuraSway(uSakuraTime, aFlex, aPhase) + vec3(microFlutter, microFlutter * 0.35, -microFlutter * 0.45);
        mvPosition = modelViewMatrix * mvPosition;
        gl_Position = projectionMatrix * mvPosition;`
      )
    }

    const leafMesh = new THREE.InstancedMesh(leafGeo, leafMat, leafCount)
    leafMesh.customDepthMaterial = leafDepthMat
    leafMesh.castShadow = true
    leafMesh.receiveShadow = true
    const leafPalette = [
      new THREE.Color('#6f9642'), // fresh spring leaf green
      new THREE.Color('#809644'), // sunlit lime-olive
      new THREE.Color('#888246'), // soft bronze-olive
      new THREE.Color('#5a7a36'), // deeper shaded cherry green
      new THREE.Color('#967c50'), // young russet-bronze tip leaf
    ]
    for (let i = 0; i < leafCount; i++) {
      const anchor = twigAnchors[Math.floor(R() * twigAnchors.length)]
      const u = R() * Math.PI * 2
      const cosP = R() * 2 - 1
      const sinP = Math.sqrt(Math.max(0, 1 - cosP * cosP))
      const rad = Math.pow(R(), 0.68) * anchor.radius * 0.94
      dummy.position.set(
        anchor.pos.x + Math.cos(u) * sinP * rad * 1.05,
        anchor.pos.y + cosP * rad * 0.62,
        anchor.pos.z + Math.sin(u) * sinP * rad * 1.05
      )
      dummy.rotation.set((R() - 0.5) * 1.4, R() * Math.PI * 2, (R() - 0.5) * 1.4)
      const sc = 0.72 + R() * 0.56
      dummy.scale.set(sc, sc * (0.85 + R() * 0.3), sc)
      dummy.updateMatrix()
      leafMesh.setMatrixAt(i, dummy.matrix)
      leafMesh.setColorAt(i, leafPalette[Math.floor(R() * leafPalette.length)].clone().multiplyScalar(0.9 + R() * 0.16))
      leafFlexArr[i] = anchor.flex
      leafPhaseArr[i] = anchor.phase + (R() - 0.5) * 0.9
    }
    leafGeo.setAttribute('aFlex', new THREE.InstancedBufferAttribute(leafFlexArr, 1))
    leafGeo.setAttribute('aPhase', new THREE.InstancedBufferAttribute(leafPhaseArr, 1))
    leafMesh.instanceMatrix.needsUpdate = true
    if (leafMesh.instanceColor) leafMesh.instanceColor.needsUpdate = true
    leafMesh.computeBoundingSphere()

    // ------------------------------------------------------------------ 4. Irregular fallen pink petal carpet beneath the canopy
    const fallenGeo = createCurvedPetalGeometry(0.064, 0.084)
    const fallenMat = new THREE.MeshStandardMaterial({
      side: THREE.DoubleSide,
      roughness: 0.78,
      metalness: 0.0,
    })
    const fallenCount = counts.fallen
    const fallenMesh = new THREE.InstancedMesh(fallenGeo, fallenMat, fallenCount)
    fallenMesh.receiveShadow = true

    const upVec = new THREE.Vector3(0, 1, 0)
    const slopeN = new THREE.Vector3()
    const slopeQ = new THREE.Quaternion()
    const yawQ = new THREE.Quaternion()
    const fallenPalette = [
      new THREE.Color('#fff2f7'),
      new THREE.Color('#fbd4e3'),
      new THREE.Color('#f4b0ca'),
      new THREE.Color('#e38ead'),
      new THREE.Color('#f9e0ea'),
    ]

    for (let i = 0; i < fallenCount; i++) {
      // Irregular radial drift denser near the trunk/roots and feathered organically outward downwind
      const ang = R() * Math.PI * 2
      const patchNoise = 0.68 + 0.56 * vnoise2(Math.cos(ang) * 2.4 + 5, Math.sin(ang) * 2.4 + 9)
      const dist = Math.pow(R(), 1.32) * 11.6 * patchNoise
      const fx = Math.cos(ang) * dist + 0.75 + (R() - 0.5) * 0.65
      const fz = Math.sin(ang) * dist + 0.4 + (R() - 0.5) * 0.65
      const wx = SAKURA_X + fx, wz = SAKURA_Z + fz
      const hy = heightAt(wx, wz)
      const moundT = Math.min(1, Math.hypot(fx, fz) / 3.4)
      const moundLift = Math.pow(1 - moundT, 2.2) * 0.22

      const hx = heightAt(wx + 0.15, wz) - heightAt(wx - 0.15, wz)
      const hz = heightAt(wx, wz + 0.15) - heightAt(wx, wz - 0.15)
      slopeN.set(-hx, 0.3, -hz).normalize()
      slopeQ.setFromUnitVectors(upVec, slopeN)
      yawQ.setFromAxisAngle(upVec, R() * Math.PI * 2)

      dummy.position.set(fx, hy - groundY + moundLift + 0.024 + R() * 0.024, fz)
      dummy.quaternion.multiplyQuaternions(slopeQ, yawQ)
      const sc = 0.7 + R() * 0.76
      dummy.scale.set(sc, sc, sc)
      dummy.updateMatrix()
      fallenMesh.setMatrixAt(i, dummy.matrix)
      // Slightly deeper damp blush right under the trunk shade
      const shadeMul = THREE.MathUtils.lerp(0.84, 1.0, THREE.MathUtils.smoothstep(dist, 0.6, 5.2))
      fallenMesh.setColorAt(i, fallenPalette[Math.floor(R() * fallenPalette.length)].clone().multiplyScalar(shadeMul))
    }
    fallenMesh.instanceMatrix.needsUpdate = true
    if (fallenMesh.instanceColor) fallenMesh.instanceColor.needsUpdate = true
    fallenMesh.computeBoundingSphere()

    // ------------------------------------------------------------------ 5. Realistic curved falling sakura petals & occasional serrated leaves
    const driftLeafCount = Math.max(18, Math.round(counts.drifting * 0.14))
    const driftPetalCount = counts.drifting - driftLeafCount

    const buildDriftSystem = (
      count: number,
      baseGeo: THREE.BufferGeometry,
      palette: THREE.Color[],
      isLeaf: boolean
    ) => {
      const dSeeds = new Float32Array(count * 4)
      const dPhys = new Float32Array(count * 4)
      const dSizes = new Float32Array(count)
      const dColors = new Float32Array(count * 3)
      for (let i = 0; i < count; i++) {
        // Spawn strictly from actual outer canopy/twig anchors (never a flat box above the tree)
        const anchor = twigAnchors[Math.floor(R() * twigAnchors.length)]
        const sx = anchor.pos.x + (R() - 0.5) * anchor.radius * 1.1
        const sy = anchor.pos.y + (R() - 0.45) * anchor.radius * 0.8
        const sz = anchor.pos.z + (R() - 0.5) * anchor.radius * 1.1
        const phase = R()
        dSeeds.set([sx, sy, sz, phase], i * 4)

        // Approximate downwind landing ground height so settled petals/leaves rest flush on terrain
        const estAirT = Math.max(2.0, sy) / (isLeaf ? 0.62 : 0.48)
        const lx = sx + estAirT * 0.52
        const lz = sz + estAirT * 0.18
        const localGround = heightAt(SAKURA_X + lx, SAKURA_Z + lz) - groundY

        const termSpeed = isLeaf ? 0.5 + R() * 0.28 : 0.36 + R() * 0.26
        const flutterFreq = isLeaf ? 1.8 + R() * 1.1 : 2.1 + R() * 1.5
        const swayAmp = isLeaf ? 0.38 + R() * 0.32 : 0.46 + R() * 0.44
        dPhys.set([termSpeed, flutterFreq, swayAmp, localGround], i * 4)

        dSizes[i] = isLeaf ? 0.8 + R() * 0.42 : 0.78 + R() * 0.56
        const c = palette[Math.floor(R() * palette.length)]
        dColors.set([c.r, c.g, c.b], i * 3)
      }

      const geo = new THREE.InstancedBufferGeometry()
      geo.index = baseGeo.index
      geo.setAttribute('position', baseGeo.attributes.position)
      geo.setAttribute('normal', baseGeo.attributes.normal)
      geo.setAttribute('aSeed', new THREE.InstancedBufferAttribute(dSeeds, 4))
      geo.setAttribute('aPhys', new THREE.InstancedBufferAttribute(dPhys, 4))
      geo.setAttribute('aSize', new THREE.InstancedBufferAttribute(dSizes, 1))
      geo.setAttribute('aColor', new THREE.InstancedBufferAttribute(dColors, 3))
      geo.instanceCount = count
      return geo
    }

    const driftPetalPalette = [
      new THREE.Color('#fff5f8'), // pale blush white
      new THREE.Color('#fde2ec'), // soft sakura pink
      new THREE.Color('#f6bfd4'), // delicate rose pink
      new THREE.Color('#ecb0c6'), // faint dusty rose
      new THREE.Color('#fff0f5'), // translucent cream blush
    ]
    const driftLeafPalette = [
      new THREE.Color('#fff5f8'), // pale blush white
      new THREE.Color('#fde2ec'), // soft pastel pink
      new THREE.Color('#f6bfd4'), // light rose
      new THREE.Color('#ecb0c6'), // faint dusty rose
    ]

    const driftPetalBase = createOrganicFallingPetalGeometry(0.072, 0.094)
    const driftLeafBase = createOrganicFallingLeafGeometry(0.068, 0.148)
    const driftGeo = buildDriftSystem(driftPetalCount, driftPetalBase, driftPetalPalette, false)
    const driftLeafGeo = buildDriftSystem(driftLeafCount, driftLeafBase, driftLeafPalette, true)

    const driftMat = new THREE.ShaderMaterial({
      vertexShader: driftingVert,
      fragmentShader: driftingFrag,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      uniforms: {
        uTime: windUniforms.uTime,
        uSun: { value: SUN },
        uFog: { value: FOG.color },
        uDusk: tod.uDusk,
        uNight: tod.uNight,
      },
    })

    // ------------------------------------------------------------------ 6. 3D Wooden Swing & Girl on Hero Bough #0
    const uLeft = 0.34
    const uRight = 0.46
    const pLeft = swingCurve ? (swingCurve as THREE.CatmullRomCurve3).getPointAt(uLeft) : new THREE.Vector3(2.98, 3.98, 0.42)
    const pRight = swingCurve ? (swingCurve as THREE.CatmullRomCurve3).getPointAt(uRight) : new THREE.Vector3(3.9, 4.18, 0.58)
    const tLeft = swingCurve ? (swingCurve as THREE.CatmullRomCurve3).getTangentAt(uLeft).normalize() : new THREE.Vector3(1, 0.2, 0.16).normalize()
    const tRight = swingCurve ? (swingCurve as THREE.CatmullRomCurve3).getTangentAt(uRight).normalize() : new THREE.Vector3(1, 0.2, 0.16).normalize()
    const branchRadL = THREE.MathUtils.lerp(swingR0, swingR1, uLeft) * 1.06
    const branchRadR = THREE.MathUtils.lerp(swingR0, swingR1, uRight) * 1.06

    const swingPivot = pLeft.clone().add(pRight).multiplyScalar(0.5)
    const swingDx = pRight.x - pLeft.x
    const swingDz = pRight.z - pLeft.z
    const swingSpan = Math.hypot(swingDx, swingDz)
    const halfSpan = swingSpan * 0.5
    const swingYaw = Math.atan2(-swingDz, swingDx)
    // Keep collider aligned to the exact sampled branch pivot
    SAKURA_SWING_COLLIDER.x = SAKURA_X + swingPivot.x
    SAKURA_SWING_COLLIDER.z = SAKURA_Z + swingPivot.z

    const localGroundUnderSwing = heightAt(SAKURA_X + swingPivot.x, SAKURA_Z + swingPivot.z) - groundY
    // Lower cozy swing height: ropes lengthen down from the branch so legs hover comfortably just above the flowers
    const seatWorldOffset = localGroundUnderSwing + 0.60
    const dropLen = Math.max(2.65, swingPivot.y - seatWorldOffset)
    // Publish exact live swing framing coordinates for the proximity camera lock
    SAKURA_SWING_FRAME.ready = true
    SAKURA_SWING_FRAME.pivotX = SAKURA_X + swingPivot.x
    SAKURA_SWING_FRAME.pivotY = groundY + swingPivot.y
    SAKURA_SWING_FRAME.pivotZ = SAKURA_Z + swingPivot.z
    SAKURA_SWING_FRAME.groundY = groundY + localGroundUnderSwing
    SAKURA_SWING_FRAME.seatY = groundY + seatWorldOffset
    SAKURA_SWING_FRAME.yaw = swingYaw
    SAKURA_SWING_FRAME.trunkX = SAKURA_X
    SAKURA_SWING_FRAME.trunkZ = SAKURA_Z
    const ropeYOffL = pLeft.y - swingPivot.y
    const ropeYOffR = pRight.y - swingPivot.y

    // Deepened rustic wooden plank extending fully underneath her hips & thighs
    const seatWidth = 1.62
    const seatHeight = 0.072
    const seatDepth = 0.50
    const seatCenterZ = -0.21 // spans z ∈ [-0.46, +0.04] cleanly behind her hanging hips & thighs
    const ropeAnchorX = seatWidth * 0.5 - 0.11 // ±0.70m outer edges cleanly outside her hands & shoulders
    const ropeAnchorZ = -0.09

    const eyeletTopY = -dropLen + seatHeight * 0.5 + 0.056
    const topL = new THREE.Vector3(-halfSpan, ropeYOffL, 0)
    const botL = new THREE.Vector3(-ropeAnchorX, eyeletTopY, ropeAnchorZ)
    const midL = topL.clone().add(botL).multiplyScalar(0.5)
    const vecL = botL.clone().sub(topL)
    const ropeLenL = vecL.length()
    const ropeQuatL = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, -1, 0), vecL.clone().normalize())

    const topR = new THREE.Vector3(halfSpan, ropeYOffR, 0)
    const botR = new THREE.Vector3(ropeAnchorX, eyeletTopY, ropeAnchorZ)
    const midR = topR.clone().add(botR).multiplyScalar(0.5)
    const vecR = botR.clone().sub(topR)
    const ropeLenR = vecR.length()
    const ropeQuatR = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, -1, 0), vecR.clone().normalize())

    const ropeTex = createRopeTexture()
    const ropeTexL = ropeTex.clone()
    ropeTexL.needsUpdate = true
    ropeTexL.repeat.set(1, Math.max(4, Math.round(ropeLenL * 8)))
    const ropeTexR = ropeTex.clone()
    ropeTexR.needsUpdate = true
    ropeTexR.repeat.set(1, Math.max(4, Math.round(ropeLenR * 8)))
    const woodTex = createDarkWoodTexture()
    const woodBumpTex = createWoodBumpTexture()
    const seatShadowTex = createSeatShadowTexture()
    const { map: girlTex, normalMap: girlNormalTex } = createGirlPlaceholders()

    const ropeMatL = new THREE.MeshStandardMaterial({ map: ropeTexL, roughness: 0.95, metalness: 0.0 })
    const ropeMatR = new THREE.MeshStandardMaterial({ map: ropeTexR, roughness: 0.95, metalness: 0.0 })
    const lashingMat = new THREE.MeshStandardMaterial({ map: ropeTex, roughness: 0.96, metalness: 0.0 })
    const woodMat = new THREE.MeshStandardMaterial({
      map: woodTex,
      bumpMap: woodBumpTex,
      bumpScale: 0.01,
      roughness: 0.68,
      metalness: 0.02,
    })
    const ironMat = new THREE.MeshStandardMaterial({ color: '#272320', roughness: 0.42, metalness: 0.78 })
    const seatShadowMat = new THREE.MeshBasicMaterial({ map: seatShadowTex, transparent: true, depthWrite: false, opacity: 0.85 })

    // Custom compositing ShaderMaterial for the girl on the swing:
    // - Balanced front-fill hemisphere + wrapped sun lighting so she is NEVER dark when backlit at sunrise/day
    // - Dynamic sky/sun rim light-wrap around hair, shoulders & arms + 1-2px soft edge feathering
    // - Atmospheric black-level lift matching garden fog/ambient so dark hair & pants feel physically present
    // - Subtle continuous life motion: gentle hair-tip breeze & slow ~4s breathing (zero face/smile distortion)
    // - Smoothly calibrated nocturnal lighting for NightGrade (soft, romantic, strictly bloom-free)
    const girlVert = /* glsl */ `
      uniform float uTime;
      varying vec2 vUv;
      varying vec3 vWorldPos;
      varying vec3 vWorldNormal;
      varying float vDist;

      void main() {
        vUv = uv;
        vec3 pos = position;

        // 1. Subtle natural breathing (~4.0s cycle) — strictly above hips/hands (v > 0.30)
        // Chest & shoulders expand gently while the head shifts rigidly by ~2.5mm (zero face stretching)
        float breath = sin(uTime * 1.57) * 0.5 + 0.5;
        float torsoMaskX = smoothstep(0.20, 0.36, uv.x) * (1.0 - smoothstep(0.72, 0.86, uv.x));
        float chestY = smoothstep(0.32, 0.50, uv.y) * (1.0 - smoothstep(0.68, 0.78, uv.y));
        float headLiftY = smoothstep(0.56, 0.74, uv.y);
        pos.y += (chestY * 0.0045 + headLiftY * 0.0026) * torsoMaskX * breath;
        pos.z += chestY * torsoMaskX * 0.0042 * breath;

        // 2. Very gentle outer hair breeze wave in sync with garden wind (strictly zero on face & smile)
        float faceDx = (uv.x - 0.545) / 0.125;
        float faceDy = (uv.y - 0.84) / 0.115;
        float faceSafe = smoothstep(0.85, 1.35, faceDx * faceDx + faceDy * faceDy);
        float hairBandY = smoothstep(0.48, 0.62, uv.y) * (1.0 - smoothstep(0.92, 0.99, uv.y));
        float leftHair = smoothstep(0.22, 0.30, uv.x) * (1.0 - smoothstep(0.42, 0.50, uv.x));
        float rightHair = smoothstep(0.62, 0.70, uv.x) * (1.0 - smoothstep(0.82, 0.90, uv.x));
        float outerHair = clamp(leftHair + rightHair, 0.0, 1.0) * hairBandY * faceSafe;
        float tipWeight = 1.0 - smoothstep(0.52, 0.86, uv.y);
        float gust = 0.65 + 0.35 * sin(uTime * 0.42 + 0.5);
        float hairWave = (sin(uTime * 1.15 + uv.y * 9.0) * 0.65 + sin(uTime * 2.05 + uv.x * 7.5 + 1.2) * 0.35) * gust;
        pos.x += hairWave * 0.0065 * outerHair * (0.45 + 0.55 * tipWeight);
        pos.z += hairWave * 0.0045 * outerHair * (0.45 + 0.55 * tipWeight);

        vec4 worldPos = modelMatrix * vec4(pos, 1.0);
        vWorldPos = worldPos.xyz;
        vWorldNormal = normalize(mat3(modelMatrix) * normal);
        vec4 mvPos = viewMatrix * worldPos;
        vDist = -mvPos.z;
        gl_Position = projectionMatrix * mvPos;
      }
    `

    const girlFrag = /* glsl */ `
      uniform sampler2D uMap;
      uniform sampler2D uNormalMap;
      uniform vec2 uTexel;
      uniform float uTime;
      uniform vec3 uSun;
      uniform vec3 uFog;
      uniform float uDusk;
      uniform float uNight;
      varying vec2 vUv;
      varying vec3 vWorldPos;
      varying vec3 vWorldNormal;
      varying float vDist;

      void main() {
        // Compute strict face-protection mask so eyes, nose, cheeks & smile NEVER shift
        float faceDx = (vUv.x - 0.545) / 0.125;
        float faceDy = (vUv.y - 0.84) / 0.115;
        float faceSafe = smoothstep(0.85, 1.35, faceDx * faceDx + faceDy * faceDy);

        // Subtle UV-space hair-tip breeze (1-2px organic drift strictly on dark hair outer edges)
        vec4 baseSample = texture2D(uMap, vUv);
        float baseLum = dot(baseSample.rgb, vec3(0.2126, 0.7152, 0.0722));
        float isDarkHair = 1.0 - smoothstep(0.055, 0.16, baseLum);
        float hBandY = smoothstep(0.49, 0.60, vUv.y) * (1.0 - smoothstep(0.90, 0.98, vUv.y));
        float hSide = clamp(
          smoothstep(0.23, 0.30, vUv.x) * (1.0 - smoothstep(0.42, 0.50, vUv.x)) +
          smoothstep(0.62, 0.70, vUv.x) * (1.0 - smoothstep(0.82, 0.89, vUv.x)),
          0.0, 1.0
        );
        float tipBias = 1.0 - smoothstep(0.54, 0.88, vUv.y);
        float gust = 0.65 + 0.35 * sin(uTime * 0.42 + 0.5);
        float uvRipple = (sin(uTime * 1.35 + vUv.y * 18.0 + vUv.x * 5.0) * 0.65 +
                          cos(uTime * 2.35 + vUv.y * 27.0) * 0.35) * gust;
        float hairUvMask = hSide * hBandY * faceSafe * isDarkHair * (0.4 + 0.6 * tipBias);
        vec2 sampleUv = vUv + vec2(uvRipple * uTexel.x * 1.65 * hairUvMask, uvRipple * uTexel.y * 0.35 * hairUvMask);

        vec4 tex = texture2D(uMap, sampleUv);

        // Tighten alpha cutout and gently erode outermost 1px fringe pixels to eliminate white halos
        vec2 px = uTexel * 1.0;
        float aL = texture2D(uMap, sampleUv + vec2(-px.x, 0.0)).a;
        float aR = texture2D(uMap, sampleUv + vec2( px.x, 0.0)).a;
        float aU = texture2D(uMap, sampleUv + vec2(0.0,  px.y)).a;
        float aD = texture2D(uMap, sampleUv + vec2(0.0, -px.y)).a;
        float ringAvg = (aL + aR + aU + aD) * 0.25;
        if (tex.a < 0.30) discard;
        float alpha = smoothstep(0.30, 0.65, min(tex.a, ringAvg * 1.15));
        if (alpha < 0.05) discard;

        // Build smooth 2.5D surface normal combining curved mesh normal + subtle luminance folds
        vec3 baseN = normalize(vWorldNormal);
        if (!gl_FrontFacing) baseN = -baseN;
        vec3 upRef = abs(baseN.y) < 0.99 ? vec3(0.0, 1.0, 0.0) : vec3(0.0, 0.0, 1.0);
        vec3 tangent = normalize(cross(upRef, baseN));
        vec3 bitangent = normalize(cross(baseN, tangent));
        vec3 tn = texture2D(uNormalMap, sampleUv).xyz * 2.0 - 1.0;
        vec3 N = normalize(baseN + tangent * (tn.x * 0.36) + bitangent * (tn.y * 0.36));

        vec3 V = normalize(cameraPosition - vWorldPos);
        vec3 sunDir = normalize(uSun);
        float sunElev = clamp(sunDir.y, 0.0, 1.0);
        // Low sun warmth peaks during sunrise/golden hour & sunset
        float warmAngle = (1.0 - smoothstep(0.16, 0.58, sunElev));
        float warmFactor = clamp(max(warmAngle * 0.85, uDusk), 0.0, 1.0);

        // Balanced front-fill hemisphere + wrapped sun shading so she is NEVER dark when backlit
        float wrapSun = clamp((dot(N, sunDir) + 0.72) / 1.72, 0.0, 1.0);
        float viewFront = clamp(dot(N, V) * 0.5 + 0.5, 0.0, 1.0);
        float hemiUp = clamp(N.y * 0.5 + 0.5, 0.0, 1.0);

        vec3 sunTint = mix(vec3(1.06, 1.02, 0.96), vec3(1.16, 0.84, 0.62), warmFactor);
        vec3 skyFill = mix(vec3(0.90, 0.95, 1.04), vec3(1.04, 0.86, 0.72), warmFactor * 0.65);
        vec3 groundBounce = mix(vec3(0.66, 0.68, 0.52), vec3(0.76, 0.60, 0.44), warmFactor * 0.6);

        // Gentle AO right where hips & both palms meet the wooden swing plank
        float contactDy = (vUv.y - 0.235) / 0.052;
        float contactAO = 1.0 - 0.16 * exp(-contactDy * contactDy);

        vec3 albedo = tex.rgb * contactAO;
        // Soft, natural exposure across morning, midday & sunset (no shadow-map blackout on her face!)
        vec3 hemiLight = mix(groundBounce, skyFill, hemiUp);
        vec3 dayLight =
          hemiLight * (0.64 + 0.22 * viewFront) +
          sunTint * (0.26 * wrapSun + 0.20 * viewFront);
        // Subtle extra warmth lifting her skin & pink blouse slightly during golden sunrise/sunset
        vec3 warmGrade = mix(vec3(1.0), vec3(1.07, 0.95, 0.88), warmFactor * 0.48);
        vec3 dayCol = albedo * dayLight * warmGrade;

        // Lift deepest digital blacks (black pants & dark hair) subtly toward ambient sky/fog color
        float aLum = dot(albedo, vec3(0.2126, 0.7152, 0.0722));
        float shadowMask = 1.0 - smoothstep(0.0, 0.20, aLum);
        vec3 blackLift = (uFog * 0.09 + vec3(0.014, 0.012, 0.018)) * contactAO;
        dayCol += blackLift * shadowMask * (0.72 + 0.28 * viewFront);

        // Subtle atmospheric haze distance factor
        float fogAmt = smoothstep(18.0, 230.0, vDist);

        // 1) Crisp, true-to-original morning/daytime appearance (zero edge halo/rim glow):
        float subtleContactAO = mix(1.0, contactAO, 0.28);
        vec3 morningDayCol = tex.rgb * 1.12 * subtleContactAO;
        morningDayCol = mix(morningDayCol, uFog, fogAmt * 0.35);
        morningDayCol = min(morningDayCol, vec3(0.95));

        // 2) Sunset / golden hour lighting (kept as tuned for uDusk, zero edge halo/rim glow)
        vec3 sunsetCol = dayCol;
        sunsetCol = mix(sunsetCol, uFog, fogAmt * 0.92);
        sunsetCol = min(sunsetCol, vec3(0.92));

        // Blend smoothly from natural morning/day into untouched sunset look
        vec3 blendedDayCol = mix(morningDayCol, sunsetCol, uDusk);

        // Night lighting: soft, natural, romantic portrait with zero edge halo/glow,
        // inverted cleanly against NightGrade so she is NEVER over-bright or glowing!
        vec3 nightBase = mix(albedo, vec3(aLum), 0.14) * vec3(0.49, 0.43, 0.51);
        vec3 nightBlackLift = vec3(0.024, 0.020, 0.036) * contactAO;
        vec3 nightTarget = min(nightBase + nightBlackLift * shadowMask, vec3(0.54));
        vec3 nLo = min(nightTarget, vec3(0.16, 0.20, 0.32));
        vec3 nHi = max(nightTarget - vec3(0.16, 0.20, 0.32), vec3(0.0));
        vec3 nightPre = nLo / vec3(0.16, 0.20, 0.32) + nHi / 0.55;

        // Smooth transition from morning/day/sunset into night with zero jump or flash
        vec3 finalCol = mix(blendedDayCol, nightPre, uNight);
        gl_FragColor = vec4(finalCol, alpha);
      }
    `

    const girlMat = new THREE.ShaderMaterial({
      vertexShader: girlVert,
      fragmentShader: girlFrag,
      transparent: true,
      depthWrite: true,
      side: THREE.DoubleSide,
      uniforms: {
        uMap: { value: girlTex },
        uNormalMap: { value: girlNormalTex },
        uTexel: { value: new THREE.Vector2(1 / 631, 1 / 828) },
        uTime: windUniforms.uTime,
        uSun: { value: SUN },
        uFog: { value: FOG.color },
        uDusk: tod.uDusk,
        uNight: tod.uNight,
      },
    })

    // Matching silhouette shadow depth material so she casts real dappled shadows onto the plank & flowers
    const girlDepthMat = new THREE.MeshDepthMaterial({
      depthPacking: THREE.RGBADepthPacking,
      map: girlTex,
      alphaTest: 0.30,
      side: THREE.DoubleSide,
    })

    // Orient coiled hemp rope lashings flush around the sloping sakura bough
    const lashingGeoL = new THREE.TorusGeometry(branchRadL, 0.025, 8, 18)
    const lashingGeoR = new THREE.TorusGeometry(branchRadR, 0.025, 8, 18)
    const lashingQuatL = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), tLeft)
    const lashingQuatR = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), tRight)

    // Beveled rustic wood plank extruded cleanly so edges catch real sunlight & rim highlights
    const bevel = 0.012
    const plankProfile = new THREE.Shape()
    const pw = seatDepth * 0.5 - bevel
    const ph = seatHeight * 0.5 - bevel
    plankProfile.moveTo(-pw, -ph)
    plankProfile.lineTo(pw, -ph)
    plankProfile.lineTo(pw, ph)
    plankProfile.lineTo(-pw, ph)
    plankProfile.closePath()
    const seatGeo = new THREE.ExtrudeGeometry(plankProfile, {
      depth: seatWidth - bevel * 2,
      bevelEnabled: true,
      bevelThickness: bevel,
      bevelSize: bevel,
      bevelSegments: 3,
      curveSegments: 4,
    })
    seatGeo.center()
    seatGeo.rotateY(Math.PI / 2)
    // Scale planar UVs naturally to wood grain aspect
    const seatPos = seatGeo.attributes.position
    const seatNorm = seatGeo.attributes.normal
    const seatUv = seatGeo.attributes.uv
    for (let i = 0; i < seatPos.count; i++) {
      const ax = Math.abs(seatNorm.getX(i)), ay = Math.abs(seatNorm.getY(i))
      if (ay > 0.5) seatUv.setXY(i, seatPos.getX(i) * 0.65 + 0.5, seatPos.getZ(i) * 1.4 + 0.5)
      else if (ax > 0.5) seatUv.setXY(i, seatPos.getZ(i) * 1.4 + 0.5, seatPos.getY(i) * 2.5 + 0.5)
      else seatUv.setXY(i, seatPos.getX(i) * 0.65 + 0.5, seatPos.getY(i) * 2.5 + 0.5)
    }
    seatUv.needsUpdate = true

    const ropeGeoL = new THREE.CylinderGeometry(0.021, 0.021, ropeLenL, 10, 1)
    const ropeGeoR = new THREE.CylinderGeometry(0.021, 0.021, ropeLenR, 10, 1)
    // Forged-iron eyelets + base flanges + underside rope knots
    const eyeletLoopGeo = new THREE.TorusGeometry(0.032, 0.009, 8, 16)
    const eyeletFlangeGeo = new THREE.CylinderGeometry(0.04, 0.046, 0.012, 14)
    const knotGeo = new THREE.SphereGeometry(0.036, 10, 8)
    const seatShadowGeo = new THREE.PlaneGeometry(1.42, 0.44)
    seatShadowGeo.rotateX(-Math.PI / 2)

    // Tiny fallen pink sakura petals resting casually on the wooden swing seat beside her
    const seatPetalGeo = createCurvedPetalGeometry(0.034, 0.046)
    const seatPetalMat = new THREE.MeshStandardMaterial({
      side: THREE.DoubleSide,
      roughness: 0.78,
      metalness: 0.0,
    })
    const seatPetalCount = 7
    const seatPetalMesh = new THREE.InstancedMesh(seatPetalGeo, seatPetalMat, seatPetalCount)
    seatPetalMesh.receiveShadow = true
    const spDummy = new THREE.Object3D()
    const spOffsets: [number, number, number][] = [
      [-0.64, -0.18, 0.5],
      [-0.57, -0.26, 1.9],
      [-0.44, -0.29, 3.1],
      [0.52, -0.24, 0.9],
      [0.62, -0.16, 2.4],
      [0.46, -0.02, 4.0],
      [-0.62, 0.08, 1.2],
    ]
    const spColors = ['#fff2f7', '#fbd4e3', '#f4b0ca', '#f9e0ea']
    spOffsets.forEach(([px, pz, ry], i) => {
      spDummy.position.set(px, -dropLen + seatHeight * 0.5 + 0.006, seatCenterZ + pz)
      spDummy.rotation.set(0, ry, 0)
      const s = 0.8 + (i % 3) * 0.16
      spDummy.scale.set(s, s, s)
      spDummy.updateMatrix()
      seatPetalMesh.setMatrixAt(i, spDummy.matrix)
      seatPetalMesh.setColorAt(i, new THREE.Color(spColors[i % spColors.length]))
    })
    seatPetalMesh.instanceMatrix.needsUpdate = true
    if (seatPetalMesh.instanceColor) seatPetalMesh.instanceColor.needsUpdate = true

    // Realistic human proportions (~1.66m image span -> head ~2.19m, seat ~0.94m, legs clear flowers)
    // Multi-segmented 2.5D curved geometry gives subtle volumetric contour around torso/shoulders/head
    // Scaled ~1.13x fuller natural presence while keeping exact palm/hip line anchored on top of the plank
    const girlH = 1.66 * 1.13
    const girlW = girlH * (631 / 828)
    const girlY = -dropLen + seatHeight * 0.5 + (0.768 - 0.5) * girlH
    const girlZ = 0.075 // sits strictly in front of the plank front lip (+0.04) so hips & thighs never clip
    const girlTiltZ = -0.024 // aligns both left & right palms flat on the exact same horizontal board
    const girlGeo = new THREE.PlaneGeometry(girlW, girlH, 24, 32)
    const gp = girlGeo.attributes.position
    const guv = girlGeo.attributes.uv
    for (let i = 0; i < gp.count; i++) {
      const u = guv.getX(i)
      const v = guv.getY(i)
      const cu = (u - 0.5) * 2.0
      // Gentle convex volumetric depth across torso, blouse, shoulders, and head
      const bodyVol = Math.max(0, 1 - cu * cu * 1.15) * THREE.MathUtils.smoothstep(v, 0.24, 0.44) * 0.075
      // Keep outstretched palms pinned flat while full hip & thigh span drapes cleanly forward in front of the plank
      const isLegSpan = 1 - THREE.MathUtils.smoothstep(Math.abs(u - 0.48), 0.28, 0.40)
      const kneeDrape = THREE.MathUtils.smoothstep(0.32 - v, 0.0, 0.105) * isLegSpan * 0.215
      // Softly cup inner palms forward slightly toward camera for crisp wrist grounding
      const wristGround = (1 - isLegSpan) * THREE.MathUtils.smoothstep(v, 0.21, 0.28) * 0.015
      gp.setZ(i, bodyVol + kneeDrape + wristGround)
    }
    gp.needsUpdate = true
    girlGeo.computeVertexNormals()

    return {
      barkTex,
      trunkGeo, trunkMat,
      moundGeo, moundMat,
      stoneBase, stoneMat, stoneMesh,
      shadowTex, shadowGeo, shadowMat,
      sprayTex, sprayGeo, blossomMat, blossomDepthMat, blossomMesh,
      leafTex, leafGeo, leafMat, leafDepthMat, leafMesh,
      fallenGeo, fallenMat, fallenMesh,
      driftPetalBase, driftLeafBase, driftGeo, driftLeafGeo, driftMat,
      swing: {
        pivot: swingPivot,
        yaw: swingYaw,
        pLeft, pRight, lashingQuatL, lashingQuatR,
        lashingGeoL, lashingGeoR, lashingMat,
        midL, midR, ropeQuatL, ropeQuatR,
        ropeAnchorX, ropeAnchorZ, seatCenterZ,
        dropLen,
        ropeGeoL, ropeGeoR, ropeMatL, ropeMatR,
        seatGeo, seatHeight, woodMat,
        eyeletLoopGeo, eyeletFlangeGeo, knotGeo, ironMat,
        seatShadowGeo, seatShadowMat,
        seatPetalGeo, seatPetalMat, seatPetalMesh,
        girlGeo, girlMat, girlDepthMat, girlY, girlZ, girlTiltZ,
        ropeTex, ropeTexL, ropeTexR, woodTex, woodBumpTex, seatShadowTex, girlTex, girlNormalTex,
      },
    }
  }, [counts.drifting, counts.fallen, counts.leaves, counts.sprays, groundY])

  const swingRef = useRef<THREE.Group>(null)
  const girlYawRef = useRef<THREE.Group>(null)
  const tmpCamLocal = useMemo(() => new THREE.Vector3(), [])

  useFrame(({ camera }, dtRaw) => {
    const dt = Math.min(dtRaw, 0.05)
    assets.shadowMat.opacity = 0.68 * (1 - 0.55 * tod.uNight.value)
    // Unified gravity-weighted pendulum motion with subtle secondary rope-tension lateral sway
    if (swingRef.current) {
      const t = windUniforms.uTime.value
      swingRef.current.rotation.x = Math.sin(t * 0.82) * 0.115 + Math.sin(t * 0.41 + 0.7) * 0.014
      swingRef.current.rotation.z = Math.sin(t * 0.41 + 1.1) * 0.012
      // Smooth constrained cylindrical view-alignment (±19°) keeping her hands firmly anchored on the plank
      if (girlYawRef.current) {
        tmpCamLocal.copy(camera.position)
        swingRef.current.worldToLocal(tmpCamLocal)
        const targetYaw = THREE.MathUtils.clamp(Math.atan2(tmpCamLocal.x, tmpCamLocal.z), -0.33, 0.33)
        girlYawRef.current.rotation.y = THREE.MathUtils.damp(girlYawRef.current.rotation.y, targetYaw, 3.5, dt)
      }
    }
  })

  // Load girl-on-swing cutout textures in an effect and swap fresh CanvasTextures onto uniforms/depth material
  useEffect(() => {
    const { girlMat, girlDepthMat, girlTex, girlNormalTex } = assets.swing
    let activeMap: THREE.CanvasTexture = girlTex
    let activeNormal: THREE.CanvasTexture = girlNormalTex

    const cancel = loadCutoutGirlTextures(GIRL_SWING_IMG, (loadedMap, loadedNormal, w, h) => {
      const prevMap = activeMap
      const prevNormal = activeNormal
      activeMap = loadedMap
      activeNormal = loadedNormal

      girlMat.uniforms.uMap.value = loadedMap
      girlMat.uniforms.uNormalMap.value = loadedNormal
      girlMat.uniforms.uTexel.value.set(1 / w, 1 / h)
      girlMat.needsUpdate = true

      girlDepthMat.map = loadedMap
      girlDepthMat.needsUpdate = true

      if (prevMap !== loadedMap) prevMap.dispose()
      if (prevNormal !== loadedNormal) prevNormal.dispose()
    })

    return () => {
      cancel()
      if (activeMap !== girlTex) activeMap.dispose()
      if (activeNormal !== girlNormalTex) activeNormal.dispose()
    }
  }, [assets])

  useEffect(() => {
    return () => {
      assets.barkTex.map.dispose()
      assets.barkTex.normalMap.dispose()
      assets.barkTex.roughnessMap.dispose()
      assets.trunkGeo.dispose()
      assets.trunkMat.dispose()
      assets.moundGeo.dispose()
      assets.moundMat.dispose()
      assets.stoneBase.dispose()
      assets.stoneMat.dispose()
      assets.shadowTex.dispose()
      assets.shadowGeo.dispose()
      assets.shadowMat.dispose()
      assets.sprayTex.dispose()
      assets.sprayGeo.dispose()
      assets.blossomMat.dispose()
      assets.blossomDepthMat.dispose()
      assets.leafTex.dispose()
      assets.leafGeo.dispose()
      assets.leafMat.dispose()
      assets.leafDepthMat.dispose()
      assets.fallenGeo.dispose()
      assets.fallenMat.dispose()
      assets.driftPetalBase.dispose()
      assets.driftLeafBase.dispose()
      assets.driftGeo.dispose()
      assets.driftLeafGeo.dispose()
      assets.driftMat.dispose()
      assets.swing.lashingGeoL.dispose()
      assets.swing.lashingGeoR.dispose()
      assets.swing.lashingMat.dispose()
      assets.swing.ropeGeoL.dispose()
      assets.swing.ropeGeoR.dispose()
      assets.swing.ropeMatL.dispose()
      assets.swing.ropeMatR.dispose()
      assets.swing.seatGeo.dispose()
      assets.swing.woodMat.dispose()
      assets.swing.eyeletLoopGeo.dispose()
      assets.swing.eyeletFlangeGeo.dispose()
      assets.swing.knotGeo.dispose()
      assets.swing.ironMat.dispose()
      assets.swing.seatShadowGeo.dispose()
      assets.swing.seatShadowMat.dispose()
      assets.swing.seatPetalGeo.dispose()
      assets.swing.seatPetalMat.dispose()
      assets.swing.girlGeo.dispose()
      assets.swing.girlMat.dispose()
      assets.swing.girlDepthMat.dispose()
      assets.swing.ropeTex.dispose()
      assets.swing.ropeTexL.dispose()
      assets.swing.ropeTexR.dispose()
      assets.swing.woodTex.dispose()
      assets.swing.woodBumpTex.dispose()
      assets.swing.seatShadowTex.dispose()
      assets.swing.girlTex.dispose()
      assets.swing.girlNormalTex.dispose()
    }
  }, [assets])

  const sw = assets.swing

  return (
    <group name="sakura-centerpiece" position={[SAKURA_X, groundY, SAKURA_Z]}>
      <mesh geometry={assets.moundGeo} material={assets.moundMat} receiveShadow />
      <primitive object={assets.stoneMesh} />
      <mesh geometry={assets.shadowGeo} material={assets.shadowMat} />
      <mesh geometry={assets.trunkGeo} material={assets.trunkMat} castShadow receiveShadow />
      <primitive object={assets.blossomMesh} />
      <primitive object={assets.leafMesh} />
      <primitive object={assets.fallenMesh} />
      <mesh geometry={assets.driftGeo} material={assets.driftMat} frustumCulled={false} />
      <mesh geometry={assets.driftLeafGeo} material={assets.driftMat} frustumCulled={false} />

      {/* Static hemp rope lashings wrapped snugly around the hero sakura branch */}
      <mesh geometry={sw.lashingGeoL} material={sw.lashingMat} position={sw.pLeft} quaternion={sw.lashingQuatL} castShadow />
      <mesh geometry={sw.lashingGeoR} material={sw.lashingMat} position={sw.pRight} quaternion={sw.lashingQuatR} castShadow />

      {/* Animated wooden swing + ropes + girl swinging as one unified physical mass */}
      <group position={sw.pivot} rotation={[0, sw.yaw, 0]}>
        <group ref={swingRef}>
          {/* Textured braided ropes connecting branch lashings to forged-iron eyelets */}
          <mesh
            geometry={sw.ropeGeoL}
            material={sw.ropeMatL}
            position={sw.midL}
            quaternion={sw.ropeQuatL}
            castShadow
          />
          <mesh
            geometry={sw.ropeGeoR}
            material={sw.ropeMatR}
            position={sw.midR}
            quaternion={sw.ropeQuatR}
            castShadow
          />

          {/* Beveled rustic dark-wood swing seat plank + realistic contact shadows for hips & both hands */}
          <mesh geometry={sw.seatGeo} material={sw.woodMat} position={[0, -sw.dropLen, sw.seatCenterZ]} castShadow receiveShadow />
          <mesh geometry={sw.seatShadowGeo} material={sw.seatShadowMat} position={[0, -sw.dropLen + sw.seatHeight * 0.5 + 0.002, sw.seatCenterZ + 0.05]} />
          <primitive object={sw.seatPetalMesh} />

          {/* Forged-iron eyelets + base flanges + underside rope knots outside her hands */}
          <mesh geometry={sw.eyeletFlangeGeo} material={sw.ironMat} position={[-sw.ropeAnchorX, -sw.dropLen + sw.seatHeight * 0.5 + 0.004, sw.ropeAnchorZ]} castShadow />
          <mesh geometry={sw.eyeletLoopGeo} material={sw.ironMat} position={[-sw.ropeAnchorX, -sw.dropLen + sw.seatHeight * 0.5 + 0.032, sw.ropeAnchorZ]} castShadow />
          <mesh geometry={sw.eyeletFlangeGeo} material={sw.ironMat} position={[sw.ropeAnchorX, -sw.dropLen + sw.seatHeight * 0.5 + 0.004, sw.ropeAnchorZ]} castShadow />
          <mesh geometry={sw.eyeletLoopGeo} material={sw.ironMat} position={[sw.ropeAnchorX, -sw.dropLen + sw.seatHeight * 0.5 + 0.032, sw.ropeAnchorZ]} castShadow />
          <mesh geometry={sw.knotGeo} material={sw.lashingMat} position={[-sw.ropeAnchorX, -sw.dropLen - sw.seatHeight * 0.5 - 0.024, sw.ropeAnchorZ]} />
          <mesh geometry={sw.knotGeo} material={sw.lashingMat} position={[sw.ropeAnchorX, -sw.dropLen - sw.seatHeight * 0.5 - 0.024, sw.ropeAnchorZ]} />

          {/* Lit 2.5D curved girl seated directly on the plank with constrained view alignment */}
          <group ref={girlYawRef} position={[0, sw.girlY, sw.girlZ]}>
            <mesh
              geometry={sw.girlGeo}
              material={sw.girlMat}
              customDepthMaterial={sw.girlDepthMat}
              rotation={[0, 0, sw.girlTiltZ]}
              visible={true}
              frustumCulled={false}
              castShadow
              receiveShadow
            />
          </group>
        </group>
      </group>
    </group>
  )
}
