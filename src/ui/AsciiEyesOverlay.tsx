import { useEffect, useRef } from 'react'
import { useValley, live } from '../store'
import { setMusicEnabled, unlockAndPlay, isMusicUnlocked } from '../audio/musicManager'

interface AlmondMask {
  /** Normalized horizontal center of eye opening (0 = left, 1 = right) */
  cx: number
  /** Normalized vertical center of eye opening (0 = top, 1 = bottom) */
  cy: number
  /** Normalized half-width of the almond opening */
  rx: number
  /** Normalized upper arch height from center */
  ryTop: number
  /** Normalized lower arch depth from center */
  ryBot: number
  /** Slight anatomical tilt in radians (follows subtle head angle) */
  tilt?: number
}

interface EyeSpec {
  url: string
  left: AlmondMask
  right: AlmondMask
  /** Subtle unsharp-mask intensity (higher for softer low-res crops) */
  sharp: number
  /** Subtle contrast multiplier centered around mid-gray */
  contrast: number
}

// Calibrated directly to the full uncropped natural dimensions of all 6 attached photos
const EYE_SPECS: EyeSpec[] = [
  {
    // eye1 (82x33): soft forward gaze
    url: '/assets/aistudio/eye1_22caf46f.jpeg',
    left:  { cx: 0.210, cy: 0.650, rx: 0.145, ryTop: 0.140, ryBot: 0.120, tilt: -0.05 },
    right: { cx: 0.770, cy: 0.600, rx: 0.165, ryTop: 0.150, ryBot: 0.125, tilt: -0.04 },
    sharp: 1.55,
    contrast: 1.24,
  },
  {
    // eye2 (90x39): soft close-up with hair strand on left edge
    url: '/assets/aistudio/eye2_b4cd3f45.jpeg',
    left:  { cx: 0.295, cy: 0.680, rx: 0.140, ryTop: 0.145, ryBot: 0.115, tilt: -0.05 },
    right: { cx: 0.855, cy: 0.620, rx: 0.135, ryTop: 0.145, ryBot: 0.115, tilt: -0.04 },
    sharp: 1.50,
    contrast: 1.24,
  },
  {
    // eye3 (992x369): high-res golden sunlit eyes with red & black bindi
    url: '/assets/aistudio/eye3_8e836c11.jpeg',
    left:  { cx: 0.215, cy: 0.615, rx: 0.120, ryTop: 0.130, ryBot: 0.105, tilt: 0.04 },
    right: { cx: 0.775, cy: 0.635, rx: 0.135, ryTop: 0.130, ryBot: 0.110, tilt: 0.03 },
    sharp: 0.80,
    contrast: 1.12,
  },
  {
    // eye4 (222x90): crisp close-up with bright window catchlights
    url: '/assets/aistudio/eye4_fa6971bb.jpeg',
    left:  { cx: 0.240, cy: 0.655, rx: 0.155, ryTop: 0.155, ryBot: 0.130, tilt: -0.02 },
    right: { cx: 0.850, cy: 0.640, rx: 0.135, ryTop: 0.155, ryBot: 0.130, tilt: -0.02 },
    sharp: 1.15,
    contrast: 1.18,
  },
  {
    // eye5 (88x34): crisp eyelashes forward gaze
    url: '/assets/aistudio/eye5_8c94e786.jpeg',
    left:  { cx: 0.220, cy: 0.670, rx: 0.130, ryTop: 0.130, ryBot: 0.105, tilt: -0.05 },
    right: { cx: 0.785, cy: 0.605, rx: 0.145, ryTop: 0.145, ryBot: 0.110, tilt: -0.05 },
    sharp: 1.55,
    contrast: 1.24,
  },
  {
    // eye6 (80x32): looking gently to viewer's left
    url: '/assets/aistudio/eye6_76a9c1bb.jpeg',
    left:  { cx: 0.135, cy: 0.690, rx: 0.120, ryTop: 0.150, ryBot: 0.120, tilt: -0.04 },
    right: { cx: 0.670, cy: 0.640, rx: 0.135, ryTop: 0.155, ryBot: 0.125, tilt: -0.04 },
    sharp: 1.55,
    contrast: 1.24,
  },
]

/** Rich 70-character luminance ramp from dark void to bright sclera / catchlight */
const RAMP = " .'`^\",:;Il!i><~+_-?][}{1)(|\\/tfjrxnuvczXYUJCLQ0OZmwqpdbkhao*#MW&8%B@$"
const LID_CHARS = ['-', '~', ':', '-', '.', '~', ';', '-']
const LASH_CHARS = ['_', '-', '=', '_']

const CAPTIONS: string[] = [
  'A gaze so warm it makes the whole universe slow down just to look back.',
  'Even the brightest stars envy the light that dances inside your eyes.',
  'Quiet, deep, and endless—the kind of beauty words can never quite hold.',
  'Even a fleeting side glance from you is enough to steal every breath.',
  'If peace had a face, it would look just like the softness in your eyes.',
  'Sunlight itself looks ordinary the moment it touches those eyes.',
]

const OPEN_HOLD_MS = 4000
const CLOSE_MS = 140
const CLOSED_HOLD_MS = 60
const OPEN_MS = 190
const DUST_DURATION_MS = 900
const REVEAL_DELAY_MS = 420
const REVEAL_DURATION_MS = 540

interface LidTone {
  r: number
  g: number
  b: number
}

interface ProcessedEye {
  spec: EyeSpec
  aspect: number
  src: HTMLCanvasElement
  leftLid: LidTone
  rightLid: LidTone
}

interface GridCache {
  cols: number
  rows: number
  cellW: number
  cellH: number
  offsetX: number
  offsetY: number
  fontSize: number
  rgb: Uint8ClampedArray
  lum: Float32Array
  edgeFade: Float32Array
}

function clamp255(v: number) {
  return v < 0 ? 0 : v > 255 ? 255 : v
}

function smoothstep(a: number, b: number, x: number) {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)))
  return t * t * (3 - 2 * t)
}

/** Sample natural upper-eyelid skin tone directly above a specific eye opening */
function sampleLidTone(data: Uint8ClampedArray, w: number, h: number, eye: AlmondMask): LidTone {
  let sr = 0, sg = 0, sb = 0, count = 0
  const cx = Math.round(eye.cx * w)
  const cy = Math.round(Math.max(0.05, eye.cy - eye.ryTop - 0.055) * h)
  const halfW = Math.max(4, Math.round(eye.rx * w * 0.55))
  const halfH = Math.max(2, Math.round(h * 0.035))

  for (let dy = -halfH; dy <= halfH; dy++) {
    for (let dx = -halfW; dx <= halfW; dx++) {
      const px = Math.max(0, Math.min(w - 1, cx + dx))
      const py = Math.max(0, Math.min(h - 1, cy + dy))
      const idx = (py * w + px) * 4
      const rr = data[idx], gg = data[idx + 1], bb = data[idx + 2]
      const lum = 0.2126 * rr + 0.7152 * gg + 0.0722 * bb
      // Ignore dark brow hairs or lash creases so the sampled tone matches true smooth eyelid skin
      if (lum > 48 && lum < 236) {
        sr += rr
        sg += gg
        sb += bb
        count++
      }
    }
  }
  if (count === 0) return { r: 152, g: 116, b: 98 }
  return {
    r: Math.round((sr / count) * 0.96),
    g: Math.round((sg / count) * 0.92),
    b: Math.round((sb / count) * 0.90),
  }
}

/** Load 100% of each eye photo uncropped at its true aspect ratio with subtle unsharp & contrast enhancement */
function prepareEyeBuffer(img: HTMLImageElement, spec: EyeSpec): ProcessedEye {
  const iw = img.naturalWidth || 1
  const ih = img.naturalHeight || 1
  const aspect = iw / ih
  const W = 340
  const H = Math.max(40, Math.round(W / aspect))

  const canvas = document.createElement('canvas')
  canvas.width = W
  canvas.height = H
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  // Draw 100% of the full original image — ZERO cropping anywhere
  ctx.drawImage(img, 0, 0, iw, ih, 0, 0, W, H)

  const id = ctx.getImageData(0, 0, W, H)
  const src = new Uint8ClampedArray(id.data)
  const dst = id.data

  const sharp = spec.sharp
  const con = spec.contrast
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      const i = (y * W + x) * 4
      const l = (y * W + (x - 1)) * 4
      const r = (y * W + (x + 1)) * 4
      const u = ((y - 1) * W + x) * 4
      const d = ((y + 1) * W + x) * 4
      for (let c = 0; c < 3; c++) {
        const blur = (src[l + c] + src[r + c] + src[u + c] + src[d + c]) * 0.25
        let val = src[i + c] + (src[i + c] - blur) * sharp
        val = (val - 118) * con + 118
        dst[i + c] = clamp255(Math.round(val))
      }
      dst[i + 3] = 255
    }
  }
  ctx.putImageData(id, 0, 0)

  // Independently sample left and right upper-eyelid skin tones to match real facial lighting gradients
  const leftLid = sampleLidTone(dst, W, H, spec.left)
  const rightLid = sampleLidTone(dst, W, H, spec.right)

  return { spec, aspect, src: canvas, leftLid, rightLid }
}

/** Build a contain-fitted ASCII grid matching the photo's exact natural aspect ratio with only a thin 4-6% edge feather */
function buildGridCache(eye: ProcessedEye, vw: number, vh: number): GridCache {
  const maxArtW = Math.min(vw * 0.92, 1340)
  const maxArtH = vh * 0.78
  let artW = maxArtW
  let artH = artW / eye.aspect
  if (artH > maxArtH) {
    artH = maxArtH
    artW = artH * eye.aspect
  }

  const targetCellH = vw < 520 ? 5.2 : vw < 900 ? 6.0 : vw < 1440 ? 6.8 : 7.4
  const cellH = targetCellH
  const cellW = cellH * 0.62
  const cols = Math.max(76, Math.min(204, Math.floor(artW / cellW)))
  const rows = Math.max(22, Math.min(82, Math.round((cols * cellW) / eye.aspect / cellH)))
  const drawW = cols * cellW
  const drawH = rows * cellH
  const offsetX = (vw - drawW) * 0.5
  const offsetY = (vh - drawH) * 0.5
  const fontSize = cellH * 1.08

  const c = document.createElement('canvas')
  c.width = cols
  c.height = rows
  const ctx = c.getContext('2d', { willReadFrequently: true })!
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(eye.src, 0, 0, cols, rows)
  const data = ctx.getImageData(0, 0, cols, rows).data

  const total = cols * rows
  const rgb = new Uint8ClampedArray(total * 3)
  const lum = new Float32Array(total)
  const edgeFade = new Float32Array(total)

  for (let r = 0; r < rows; r++) {
    const v = (r + 0.5) / rows
    const ey = Math.min(v, 1 - v)
    // Very subtle ~5% feather strictly along the outermost top/bottom perimeter
    const fadeY = smoothstep(0.0, 0.055, ey)

    for (let col = 0; col < cols; col++) {
      const u = (col + 0.5) / cols
      const ex = Math.min(u, 1 - u)
      // Very subtle ~4.5% feather strictly along the outermost left/right perimeter
      const fadeX = smoothstep(0.0, 0.045, ex)
      const idx = r * cols + col
      const p = idx * 4

      edgeFade[idx] = fadeX * fadeY

      // Gentle negative-space luminance/saturation compensation for rich colored ASCII on pure black
      const rawR = data[p]
      const rawG = data[p + 1]
      const rawB = data[p + 2]
      const avg = (rawR + rawG + rawB) / 3
      const sat = 1.14
      const gain = 1.24
      const rr = clamp255(Math.round((avg + (rawR - avg) * sat) * gain))
      const gg = clamp255(Math.round((avg + (rawG - avg) * sat) * gain))
      const bb = clamp255(Math.round((avg + (rawB - avg) * sat) * gain))

      rgb[idx * 3] = rr
      rgb[idx * 3 + 1] = gg
      rgb[idx * 3 + 2] = bb
      lum[idx] = (0.2126 * rr + 0.7152 * gg + 0.0722 * bb) / 255
    }
  }

  return { cols, rows, cellW, cellH, offsetX, offsetY, fontSize, rgb, lum, edgeFade }
}

/** Evaluates anatomically accurate dual almond eyelid masks — eyebrows, nose bridge, bindi & cheeks stay 100% untouched */
function evalAlmondBlink(
  u: number,
  v: number,
  eye: ProcessedEye,
  blink: number
): { covered: boolean; isLash: boolean; lid: LidTone; shade: number } | null {
  if (blink <= 0.004) return null

  const pairs: [AlmondMask, LidTone][] = [
    [eye.spec.left, eye.leftLid],
    [eye.spec.right, eye.rightLid],
  ]

  for (const [mask, lid] of pairs) {
    const t = mask.tilt ?? 0
    const cosT = Math.cos(t)
    const sinT = Math.sin(t)
    const ox = u - mask.cx
    const oy = v - mask.cy
    // Rotate into the eye opening's local tilted coordinate frame
    const lx = ox * cosT + oy * sinT
    const ly = -ox * sinT + oy * cosT

    const dx = lx / mask.rx
    if (Math.abs(dx) >= 1.0) continue

    // True almond arch: smoothly rounded across iris, tapering tightly into inner & outer corners
    const arch = Math.pow(Math.max(0, 1 - dx * dx), 0.72)
    const topY = -mask.ryTop * arch
    const botY = mask.ryBot * arch
    const span = botY - topY
    if (span <= 0.002) continue

    // Strictly skip anything outside the exact almond eye opening
    if (ly < topY || ly > botY) continue

    // Upper eyelid sweeps smoothly down ~78% to meet a subtle ~22% lower-lid lift
    const meetY = topY + span * 0.78
    const upperLidY = topY + (meetY - topY) * blink
    const lowerLidY = botY - (botY - meetY) * blink

    if (ly <= upperLidY) {
      const edgeDist = upperLidY - ly
      const lashThickness = Math.max(0.020, mask.ryTop * 0.22)
      const isLash = edgeDist < lashThickness && Math.abs(dx) < 0.96
      const shade = 0.80 + 0.20 * Math.sin(((ly - topY) / Math.max(0.001, span)) * Math.PI)
      return { covered: true, isLash, lid, shade }
    }

    if (ly >= lowerLidY) {
      const edgeDist = ly - lowerLidY
      const lashThickness = Math.max(0.012, mask.ryBot * 0.14)
      const isLash = edgeDist < lashThickness && blink > 0.4 && Math.abs(dx) < 0.92
      const shade = 0.76 + 0.18 * (1 - (ly - lowerLidY) / Math.max(0.001, botY - lowerLidY))
      return { covered: true, isLash, lid, shade }
    }
  }

  return null
}

/** Word-wrap serif italic caption cleanly to fit comfortably within maxW */
function wrapCaption(ctx: CanvasRenderingContext2D, text: string, maxW: number): string[] {
  const words = text.split(' ')
  const lines: string[] = []
  let line = ''
  for (const w of words) {
    const test = line ? `${line} ${w}` : w
    if (ctx.measureText(test).width > maxW && line) {
      lines.push(line)
      line = w
    } else {
      line = test
    }
  }
  if (line) lines.push(line)
  return lines
}

/** Deterministic lightweight 2D hash for organic jagged Endgame disintegration fronts */
function dustHash(x: number, y: number): number {
  const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453123
  return s - Math.floor(s)
}

interface DustParticlePool {
  count: number
  cap: number
  /** Current X (CSS px) */
  x: Float32Array
  /** Current Y (CSS px) */
  y: Float32Array
  /** Initial velocity X (px/s) */
  vx: Float32Array
  /** Initial velocity Y (px/s) */
  vy: Float32Array
  /** Normalized start time (0..1 of DUST_DURATION_MS) when pixel detaches */
  start: Float32Array
  /** Particle lifetime in seconds after detach */
  life: Float32Array
  /** Particle visual size in CSS px (1.0..2.1) */
  size: Float32Array
  /** Curl turbulence phase */
  phase: Float32Array
  /** Color shade index (0 = warm white, 1 = soft ash, 2 = muted dust) */
  shade: Uint8Array
  /** Whether particle has been released from its letter */
  active: Uint8Array
}

function createParticlePool(cap: number): DustParticlePool {
  return {
    count: 0,
    cap,
    x: new Float32Array(cap),
    y: new Float32Array(cap),
    vx: new Float32Array(cap),
    vy: new Float32Array(cap),
    start: new Float32Array(cap),
    life: new Float32Array(cap),
    size: new Float32Array(cap),
    phase: new Float32Array(cap),
    shade: new Uint8Array(cap),
    active: new Uint8Array(cap),
  }
}

const DUST_COLORS = ['#f8f6f2', '#ded8d0', '#a9a098']

export default function AsciiEyesOverlay() {
  const eyesOpen = useValley((s) => s.eyesOpen)
  const sound = useValley((s) => s.sound)
  const set = useValley((s) => s.set)
  const toggleSound = () => {
    if (sound && !isMusicUnlocked()) {
      unlockAndPlay()
      return
    }
    const next = !sound
    setMusicEnabled(next)
    set({ sound: next })
  }
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const captionCanvasRef = useRef<HTMLCanvasElement>(null)
  const eyesRef = useRef<ProcessedEye[]>([])
  const cacheRef = useRef<{ vw: number; vh: number; grids: GridCache[] }>({ vw: 0, vh: 0, grids: [] })

  // Preload all 6 eye images uncropped on mount so opening the overlay is instant
  useEffect(() => {
    let cancelled = false
    const loaded: (ProcessedEye | null)[] = new Array(EYE_SPECS.length).fill(null)

    EYE_SPECS.forEach((spec, idx) => {
      const img = new Image()
      img.crossOrigin = 'anonymous'
      img.onload = () => {
        if (cancelled) return
        loaded[idx] = prepareEyeBuffer(img, spec)
        eyesRef.current = loaded.filter((e): e is ProcessedEye => e !== null)
        cacheRef.current = { vw: 0, vh: 0, grids: [] }
      }
      img.src = spec.url
    })

    return () => {
      cancelled = true
    }
  }, [])

  // Pause garden inputs and handle Escape to close straight back to the locked swing view
  useEffect(() => {
    live.eyesOpen = eyesOpen
    if (!eyesOpen) return
    live.move.x = 0
    live.move.y = 0
    live.look.x = 0
    live.look.y = 0
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        set({ eyesOpen: false })
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      live.eyesOpen = false
    }
  }, [eyesOpen, set])

  // Render full uncropped colored ASCII eyes with dual almond blink-to-switch cycle
  useEffect(() => {
    if (!eyesOpen) return
    const canvas = canvasRef.current
    const capCanvas = captionCanvasRef.current
    if (!canvas || !capCanvas) return
    const ctx = canvas.getContext('2d', { alpha: false })
    const capCtx = capCanvas.getContext('2d')
    if (!ctx || !capCtx) return

    let rafId = 0
    let activeIdx = 0
    type BlinkState = 'open' | 'closing' | 'closed' | 'opening'
    let state: BlinkState = 'open'
    let phaseTime = 0
    let lastNow = performance.now()
    let dpr = Math.min(window.devicePixelRatio || 1, 2)
    let vw = window.innerWidth
    let vh = window.innerHeight

    // Offscreen caption bitmap & wipe scratch buffers for crisp Thanos dust-evaporation
    const textSrc = document.createElement('canvas')
    const textSrcCtx = textSrc.getContext('2d', { willReadFrequently: true })!
    const wipeCanvas = document.createElement('canvas')
    const wipeCtx = wipeCanvas.getContext('2d')!
    const pool = createParticlePool(3400)

    let capW = 0
    let capH = 0
    let capFontSize = 20
    let capLineH = 30
    let minInkX = 0
    let maxInkX = 1
    let captionIdx = 0
    let dustActive = false
    let dustElapsed = 0
    let revealActive = true
    let revealElapsed = 0
    let textDirty = true

    const renderCaptionSource = (idx: number) => {
      if (capW <= 0 || capH <= 0) return
      const text = CAPTIONS[idx % CAPTIONS.length]
      textSrc.width = Math.max(1, Math.round(capW * dpr))
      textSrc.height = Math.max(1, Math.round(capH * dpr))
      textSrcCtx.setTransform(dpr, 0, 0, dpr, 0, 0)
      textSrcCtx.clearRect(0, 0, capW, capH)
      textSrcCtx.font = `italic 500 ${capFontSize}px "Cormorant Garamond", Georgia, serif`
      textSrcCtx.textAlign = 'center'
      textSrcCtx.textBaseline = 'middle'
      textSrcCtx.fillStyle = '#f8f6f2'
      textSrcCtx.shadowColor = 'rgba(248, 232, 224, 0.24)'
      textSrcCtx.shadowBlur = 10

      const maxTextW = Math.min(capW * 0.88, 720)
      const lines = wrapCaption(textSrcCtx, text, maxTextW)
      const blockH = lines.length * capLineH
      const startY = capH * 0.5 - blockH * 0.5 + capLineH * 0.5
      lines.forEach((line, i) => {
        textSrcCtx.fillText(line, capW * 0.5, startY + i * capLineH)
      })
      textDirty = false
    }

    /** Sample rendered text pixels into the pre-allocated dust pool for organic left-to-right disintegration */
    const triggerDustEvaporation = (fromIdx: number) => {
      renderCaptionSource(fromIdx)
      const bw = textSrc.width
      const bh = textSrc.height
      if (bw <= 0 || bh <= 0) return
      const data = textSrcCtx.getImageData(0, 0, bw, bh).data

      // Find horizontal ink bounds so the disintegration wave sweeps snugly across the actual words
      minInkX = capW
      maxInkX = 0
      const scanStep = dpr >= 1.5 ? 2 : 1
      for (let y = 0; y < bh; y += scanStep * 2) {
        for (let x = 0; x < bw; x += scanStep * 2) {
          if (data[(y * bw + x) * 4 + 3] > 60) {
            const cx = x / dpr
            if (cx < minInkX) minInkX = cx
            if (cx > maxInkX) maxInkX = cx
          }
        }
      }
      if (maxInkX <= minInkX) {
        minInkX = capW * 0.15
        maxInkX = capW * 0.85
      }
      const inkSpan = Math.max(1, maxInkX - minInkX)

      // Collect candidate text pixels and subsample cleanly into ~2200–3200 fine specks
      let count = 0
      const sampleStep = Math.max(1, Math.round(dpr * (vw < 600 ? 1.5 : 1.8)))
      for (let y = 0; y < bh && count < pool.cap; y += sampleStep) {
        for (let x = 0; x < bw && count < pool.cap; x += sampleStep) {
          const a = data[(y * bw + x) * 4 + 3]
          if (a < 85) continue
          const px = x / dpr
          const py = y / dpr
          const nx = (px - minInkX) / inkSpan
          const noise = dustHash(x * 0.37, y * 0.53)
          const wisp = dustHash(Math.floor(px / 18), Math.floor(py / 12)) * 0.16

          pool.x[count] = px
          pool.y[count] = py
          // Sweep wave organically from left edge to right edge over ~54% of dust duration
          pool.start[count] = Math.max(0, Math.min(0.54, nx * 0.44 + wisp + (noise - 0.5) * 0.08))
          pool.life[count] = 0.36 + noise * 0.28 // seconds each speck floats before vanishing
          pool.vx[count] = 22 + noise * 58
          pool.vy[count] = -(14 + dustHash(y * 0.19, x * 0.41) * 40)
          pool.size[count] = 1.0 + dustHash(x * 0.71, y * 0.29) * 1.15
          pool.phase[count] = noise * Math.PI * 2
          pool.shade[count] = noise > 0.58 ? 0 : noise > 0.24 ? 1 : 2
          pool.active[count] = 0
          count++
        }
      }
      pool.count = count
      dustActive = count > 0
      dustElapsed = 0
      revealActive = false
      revealElapsed = 0
    }

    const syncSize = () => {
      dpr = Math.min(window.devicePixelRatio || 1, 2)
      vw = window.innerWidth
      vh = window.innerHeight
      canvas.width = Math.max(1, Math.round(vw * dpr))
      canvas.height = Math.max(1, Math.round(vh * dpr))
      canvas.style.width = `${vw}px`
      canvas.style.height = `${vh}px`

      capW = Math.min(vw * 0.92, 820)
      capH = vw < 600 ? 132 : 124
      capFontSize = vw < 520 ? 17 : vw < 900 ? 20 : 24
      capLineH = Math.round(capFontSize * 1.45)
      capCanvas.width = Math.max(1, Math.round(capW * dpr))
      capCanvas.height = Math.max(1, Math.round(capH * dpr))
      capCanvas.style.width = `${capW}px`
      capCanvas.style.height = `${capH}px`
      wipeCanvas.width = capCanvas.width
      wipeCanvas.height = capCanvas.height

      textDirty = true
      renderCaptionSource(captionIdx)
      cacheRef.current = { vw: 0, vh: 0, grids: [] }
    }

    syncSize()
    window.addEventListener('resize', syncSize)
    // Re-render caption once custom webfont finishes loading so Cormorant Garamond is crisp
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(() => {
        textDirty = true
        renderCaptionSource(captionIdx)
      }).catch(() => {})
    }

    const rampMax = RAMP.length - 1

    const frame = (now: number) => {
      rafId = requestAnimationFrame(frame)
      const dt = Math.min(50, Math.max(0, now - lastNow))
      lastNow = now

      const eyes = eyesRef.current
      if (eyes.length === 0) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
        ctx.fillStyle = '#000000'
        ctx.fillRect(0, 0, vw, vh)
        return
      }

      if (cacheRef.current.vw !== vw || cacheRef.current.vh !== vh || cacheRef.current.grids.length !== eyes.length) {
        cacheRef.current = {
          vw,
          vh,
          grids: eyes.map((e) => buildGridCache(e, vw, vh)),
        }
      }

      // Deterministic 4-state blink machine: strictly ONE blink & ONE guaranteed swap per image
      phaseTime += dt
      let blink = 0
      if (state === 'open') {
        blink = 0
        if (phaseTime >= OPEN_HOLD_MS) {
          // Trigger Endgame dust evaporation on the current caption synced right as eyelids begin to close
          triggerDustEvaporation(activeIdx % CAPTIONS.length)
          state = 'closing'
          phaseTime = 0
        }
      } else if (state === 'closing') {
        const p = Math.min(1, phaseTime / CLOSE_MS)
        blink = p * p * p // ease-in
        if (p >= 1) {
          blink = 1
          state = 'closed'
          phaseTime = 0
          activeIdx = (activeIdx + 1) % eyes.length
        }
      } else if (state === 'closed') {
        blink = 1
        if (phaseTime >= CLOSED_HOLD_MS) {
          state = 'opening'
          phaseTime = 0
        }
      } else {
        const p = Math.min(1, phaseTime / OPEN_MS)
        blink = Math.pow(1 - p, 3) // ease-out back to open
        if (p >= 1) {
          blink = 0
          state = 'open'
          phaseTime = 0
        }
      }

      const safeIdx = activeIdx % eyes.length
      const activeEye = eyes[safeIdx]
      const grid = cacheRef.current.grids[safeIdx]
      if (!grid) return

      const { cols, rows, cellW, cellH, offsetX, offsetY, fontSize, rgb, lum, edgeFade } = grid

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.fillStyle = '#000000'
      ctx.fillRect(0, 0, vw, vh)

      ctx.font = `700 ${fontSize}px ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace`
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'

      const timeSec = now * 0.001

      for (let r = 0; r < rows; r++) {
        const v = (r + 0.5) / rows
        const py = offsetY + (r + 0.5) * cellH

        for (let c = 0; c < cols; c++) {
          const idx = r * cols + c
          const fade = edgeFade[idx]
          if (fade < 0.02) continue

          const u = (c + 0.5) / cols
          const px = offsetX + (c + 0.5) * cellW

          // Only cells strictly inside each almond eye opening morph during a blink
          const b = evalAlmondBlink(u, v, activeEye, blink)
          if (b && b.covered) {
            if (b.isLash) {
              const lr = Math.round(30 * fade)
              const lg = Math.round(22 * fade)
              const lb = Math.round(20 * fade)
              const ch = LASH_CHARS[(c + r) % LASH_CHARS.length]
              ctx.fillStyle = `rgb(${lr},${lg},${lb})`
              ctx.fillText(ch, px, py)
            } else {
              const sr = Math.round(b.lid.r * b.shade * fade)
              const sg = Math.round(b.lid.g * b.shade * fade)
              const sb = Math.round(b.lid.b * b.shade * fade)
              const ch = LID_CHARS[(c * 3 + r * 5) % LID_CHARS.length]
              ctx.fillStyle = `rgb(${sr},${sg},${sb})`
              ctx.fillText(ch, px, py)
            }
            continue
          }

          let cellLum = lum[idx]
          const ri = idx * 3
          let cr = rgb[ri]
          let cg = rgb[ri + 1]
          let cb = rgb[ri + 2]

          // Subtle catchlight shimmer strictly on bright eye highlights
          if (cellLum > 0.62) {
            const shim = 1 + Math.sin(timeSec * 2.5 + c * 0.41 + r * 0.53) * 0.055
            cellLum = Math.min(1, cellLum * shim)
            cr = Math.min(255, Math.round(cr * shim))
            cg = Math.min(255, Math.round(cg * shim))
            cb = Math.min(255, Math.round(cb * shim))
          }

          const charIdx = Math.min(rampMax, Math.max(0, Math.floor(cellLum * rampMax)))
          const ch = RAMP[charIdx]
          if (ch === ' ') continue

          const rr = Math.round(cr * fade)
          const gg = Math.round(cg * fade)
          const bb = Math.round(cb * fade)
          if (rr < 4 && gg < 4 && bb < 4) continue

          ctx.fillStyle = `rgb(${rr},${gg},${bb})`
          ctx.fillText(ch, px, py)
        }
      }

      // -------------------------------------------------- DPR-aware Caption & Thanos Endgame Dust Pass
      capCtx.setTransform(dpr, 0, 0, dpr, 0, 0)
      capCtx.clearRect(0, 0, capW, capH)

      if (dustActive) {
        dustElapsed += dt
        const norm = Math.min(1, dustElapsed / DUST_DURATION_MS)
        const dtSec = dt * 0.001

        // 1) Draw remaining un-dissolved crisp serif text using a soft noisy wipe receding left-to-right
        if (norm < 0.60) {
          const frontX = minInkX + (maxInkX - minInkX) * Math.min(1, norm / 0.50)
          wipeCtx.setTransform(1, 0, 0, 1, 0, 0)
          wipeCtx.globalCompositeOperation = 'source-over'
          wipeCtx.clearRect(0, 0, wipeCanvas.width, wipeCanvas.height)
          wipeCtx.drawImage(textSrc, 0, 0)

          wipeCtx.setTransform(dpr, 0, 0, dpr, 0, 0)
          wipeCtx.globalCompositeOperation = 'destination-out'
          const wipeGrad = wipeCtx.createLinearGradient(frontX - 38, 0, frontX + 26, 0)
          wipeGrad.addColorStop(0, 'rgba(0,0,0,1)')
          wipeGrad.addColorStop(1, 'rgba(0,0,0,0)')
          wipeCtx.fillStyle = wipeGrad
          wipeCtx.fillRect(0, 0, capW, capH)
          wipeCtx.globalCompositeOperation = 'source-over'

          capCtx.drawImage(wipeCanvas, 0, 0, capW, capH)
        }

        // 2) Update & draw drifting warm-white/soft-ash dust specks detached along the wave
        let anyAlive = false
        for (let i = 0; i < pool.count; i++) {
          const st = pool.start[i]
          if (norm < st) {
            anyAlive = true
            continue
          }
          const age = (dustElapsed - st * DUST_DURATION_MS) * 0.001
          const life = pool.life[i]
          if (age >= life) continue
          anyAlive = true

          if (!pool.active[i]) {
            pool.active[i] = 1
          }
          const lifeT = age / life
          const curl = Math.sin(age * 9.5 + pool.phase[i]) * 24
          pool.x[i] += (pool.vx[i] * (0.65 + lifeT * 0.55) + curl * 0.45) * dtSec
          pool.y[i] += (pool.vy[i] * (0.75 + lifeT * 0.35) + Math.cos(age * 7.0 + pool.phase[i]) * 14) * dtSec

          const alpha = Math.pow(1 - lifeT, 1.45) * 0.92
          if (alpha < 0.02) continue
          capCtx.globalAlpha = alpha
          capCtx.fillStyle = DUST_COLORS[pool.shade[i]]
          const sz = pool.size[i] * (1 - lifeT * 0.25)
          capCtx.fillRect(pool.x[i], pool.y[i], sz, sz)
        }
        capCtx.globalAlpha = 1

        // 3) Begin revealing the new caption right as the eyelids finish opening onto the new pair of eyes
        if (dustElapsed >= REVEAL_DELAY_MS && !revealActive) {
          captionIdx = activeIdx % CAPTIONS.length
          renderCaptionSource(captionIdx)
          revealActive = true
          revealElapsed = 0
        }

        if (!anyAlive && dustElapsed >= DUST_DURATION_MS) {
          dustActive = false
          pool.count = 0
        }
      }

      // Draw incoming / steady crisp caption
      if (revealActive) {
        if (textDirty) renderCaptionSource(captionIdx)
        revealElapsed += dt
        const p = Math.min(1, revealElapsed / REVEAL_DURATION_MS)
        const e = 1 - Math.pow(1 - p, 3)
        const liftY = (1 - e) * 10
        capCtx.globalAlpha = e
        capCtx.drawImage(textSrc, 0, liftY, capW, capH)
        capCtx.globalAlpha = 1
      } else if (!dustActive) {
        if (textDirty) renderCaptionSource(captionIdx)
        capCtx.drawImage(textSrc, 0, 0, capW, capH)
      }
    }

    rafId = requestAnimationFrame(frame)
    return () => {
      cancelAnimationFrame(rafId)
      window.removeEventListener('resize', syncSize)
      pool.count = 0
    }
  }, [eyesOpen])

  return (
    <div
      className={`eyes-overlay ${eyesOpen ? 'on' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-hidden={!eyesOpen}
      aria-label="Eyes in the dark"
    >
      <h2 className="eyes-title">These angelic eyes...</h2>
      <canvas ref={canvasRef} className="eyes-canvas" />
      <canvas ref={captionCanvasRef} className="eyes-caption-canvas" aria-hidden="true" />
      <div className="eyes-actions">
        <button
          className="eyes-close"
          data-sound-toggle="true"
          onClick={toggleSound}
          aria-pressed={sound}
          aria-label={sound ? 'Mute music' : 'Unmute music'}
          title={sound ? 'Mute music' : 'Unmute music'}
          tabIndex={eyesOpen ? 0 : -1}
        >
          {sound ? (
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M4 9v6h4l5 4V5L8 9H4z" fill="currentColor" stroke="none" />
              <path d="M16 8.5a5 5 0 0 1 0 7M18.5 6a8.5 8.5 0 0 1 0 12" fill="none" />
            </svg>
          ) : (
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M4 9v6h4l5 4V5L8 9H4z" fill="currentColor" stroke="none" />
              <path d="M17 9.5l5 5M22 9.5l-5 5" fill="none" />
            </svg>
          )}
        </button>
        <button
          className="eyes-close"
          onClick={() => set({ eyesOpen: false })}
          aria-label="Close"
          title="Close"
          tabIndex={eyesOpen ? 0 : -1}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M6 6l12 12M18 6L6 18" fill="none" />
          </svg>
        </button>
      </div>
    </div>
  )
}
