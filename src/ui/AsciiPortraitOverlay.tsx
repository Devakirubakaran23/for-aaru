import { useEffect, useRef } from 'react'
import { useValley, live } from '../store'
import { setMusicEnabled, unlockAndPlay, isMusicUnlocked } from '../audio/musicManager'

const PORTRAIT_URL = '/assets/aistudio/image_d443c549.png'

const HEARTFELT_PARAGRAPH =
  'Happy birthday to one of the rarest souls I have ever known... My dear Aaru. There is a kind of warmth in you that effortlessly brightens every moment we speak. Your eyes are the most breathtaking thing I have ever seen—a quiet, endless beauty that feels like its own little universe—and your smile has a magic all its own, strong enough to turn even the darkest of days into light the very second I see it. From the way you care—so deeply, so quietly, and so genuinely—to that adorable, cutest childishness of yours that makes the whole world feel lighter, there is truly no one else like you. You are completely one of a kind, and simply knowing you has changed me for the better in ways I will always be grateful for. Today is all about celebrating the wonderful person you are, and I hope this year brings you endless peace, laughter, and every bit of happiness your heart deserves.'

const SIGNATURE_LINE = '— From the soul that never stops saying your name... Aaru.'

/** Fine luminance ramp for hair, embroidery, kurti, eyes, lashes, brows, bindi & smile */
const RAMP = " .'`^\",:;Il!i><~+_-?][}{1)(|\\/tfjrxnuvczXYUJCLQ0OZmwqpdbkhao*#MW&8%B@$"
/** Gentle, even-coverage ramp for smooth facial skin so shadows stay warm and highlights never blow out */
const SKIN_RAMP = '.,:;-~=+*o%#'
const LID_CHARS = ['-', '~', ':', '-', '.', '~', ';', '-']
const LASH_CHARS = ['_', '-', '=', '_']

// Single natural human blink cadence (~4.5s open hold -> 130ms close -> 50ms hold -> 180ms open)
const OPEN_HOLD_MS = 4500
const CLOSE_MS = 130
const CLOSED_HOLD_MS = 50
const OPEN_MS = 180

interface TiltedAlmondMask {
  /** Normalized horizontal center of eye opening (0..1) */
  cx: number
  /** Normalized vertical center of eye opening (0..1) */
  cy: number
  /** Equal-aspect half-width of the almond opening */
  rx: number
  /** Equal-aspect upper arch height */
  ryTop: number
  /** Equal-aspect lower arch depth */
  ryBot: number
  /** Clockwise tilt angle in radians (~18°) */
  tilt: number
}

interface LidTone {
  r: number
  g: number
  b: number
}

interface PreparedPortrait {
  src: HTMLCanvasElement
  srcW: number
  srcH: number
  srcData: Uint8ClampedArray
  aspect: number
  leftEye: TiltedAlmondMask
  rightEye: TiltedAlmondMask
  leftLid: LidTone
  rightLid: LidTone
}

interface EyeCellEntry {
  c: number
  r: number
  px: number
  py: number
  /** 0 = left eye, 1 = right eye */
  eyeIdx: 0 | 1
  /** Local normalized horizontal position inside almond (-1..1) */
  dx: number
  /** Local equal-aspect Y inside almond */
  ly: number
  /** Almond upper & lower edge Y at this dx */
  topY: number
  botY: number
}

interface HairCellEntry {
  c: number
  r: number
  u: number
  v: number
  srcX: number
  srcY: number
  px: number
  py: number
  baseR: number
  baseG: number
  baseB: number
  weight: number
}

interface PortraitCache {
  cols: number
  rows: number
  cellW: number
  cellH: number
  offsetX: number
  offsetY: number
  fontSize: number
  staticCanvas: HTMLCanvasElement
  hairCells: HairCellEntry[]
  eyeCells: EyeCellEntry[]
}

function smoothstep(a: number, b: number, x: number) {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)))
  return t * t * (3 - 2 * t)
}

/** Smooth tilted elliptical mask over her facial skin (1.0 on cheeks/forehead/nose/chin, 0.0 on hair/background/kurti) */
function computeFaceSkinMask(u: number, v: number, aspect: number): number {
  const fCos = Math.cos(0.314)
  const fSin = Math.sin(0.314)
  const fox = (u - 0.470) * aspect
  const foy = v - 0.398
  const flx = (fox * fCos + foy * fSin) / 0.165
  const fly = (-fox * fSin + foy * fCos) / 0.232
  const d = Math.hypot(flx, fly)
  return 1 - smoothstep(0.70, 1.16, d)
}

/** High-detail feature mask (0..1) keeping eyes, lashes, catchlights, brows, red-and-black bindi & smile sharp */
function computeFeatureSharpnessMask(
  u: number,
  v: number,
  aspect: number,
  leftEye: TiltedAlmondMask,
  rightEye: TiltedAlmondMask
): number {
  let m = 0

  // Left & right eye openings + upper eyelashes + eyebrows
  const eyes = [leftEye, rightEye]
  for (const eye of eyes) {
    const cosT = Math.cos(eye.tilt)
    const sinT = Math.sin(eye.tilt)
    const cx = eye.cx + (sinT * 0.022) / aspect
    const cy = eye.cy - cosT * 0.022
    const ox = (u - cx) * aspect
    const oy = v - cy
    const lx = (ox * cosT + oy * sinT) / (eye.rx * 1.48)
    const ly = (-ox * sinT + oy * cosT) / (eye.ryTop * 3.1)
    const d = Math.hypot(lx, ly)
    m = Math.max(m, 1 - smoothstep(0.68, 1.15, d))
  }

  // Red-and-black bindi centered between eyebrows
  const bindiD = Math.hypot(((u - 0.506) * aspect) / 0.024, (v - 0.328) / 0.036)
  m = Math.max(m, 1 - smoothstep(0.55, 1.15, bindiD))

  // Smile / lips / teeth
  const mCos = Math.cos(0.314)
  const mSin = Math.sin(0.314)
  const mox = (u - 0.415) * aspect
  const moy = v - 0.515
  const mlx = (mox * mCos + moy * mSin) / 0.095
  const mly = (-mox * mSin + moy * mCos) / 0.052
  const mouthD = Math.hypot(mlx, mly)
  m = Math.max(m, 1 - smoothstep(0.62, 1.15, mouthD))

  return Math.min(1, m)
}

/**
 * Refine seed eye coordinates by snapping to the dark iris + bright sclera cluster
 * strictly within a tight local search window so the tilted almond masks lock onto her real eyes.
 */
function snapEyeOpening(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  aspect: number,
  seed: TiltedAlmondMask
): TiltedAlmondMask {
  const cosT = Math.cos(seed.tilt)
  const sinT = Math.sin(seed.tilt)
  const winX = Math.round((seed.rx * 1.15 * w) / aspect)
  const winY = Math.round(seed.ryTop * 2.2 * h)
  const cx0 = Math.round(seed.cx * w)
  const cy0 = Math.round(seed.cy * h)

  let wx = 0
  let wy = 0
  let wSum = 0
  for (let dy = -winY; dy <= winY; dy++) {
    for (let dx = -winX; dx <= winX; dx++) {
      const px = cx0 + dx
      const py = cy0 + dy
      if (px < 0 || px >= w || py < 0 || py >= h) continue
      const u = (px + 0.5) / w
      const v = (py + 0.5) / h
      const ox = (u - seed.cx) * aspect
      const oy = v - seed.cy
      const lx = (ox * cosT + oy * sinT) / (seed.rx * 1.05)
      const ly = (-ox * sinT + oy * cosT) / (seed.ryTop * 1.35)
      if (lx * lx + ly * ly > 1.0) continue

      const i = (py * w + px) * 4
      const r = data[i]
      const g = data[i + 1]
      const b = data[i + 2]
      const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255
      const maxC = Math.max(r, g, b)
      const minC = Math.min(r, g, b)
      const sat = maxC > 0 ? (maxC - minC) / maxC : 0

      const isIris = lum < 0.22 && sat < 0.45
      const isSclera = lum > 0.50 && sat < 0.34
      if (isIris || isSclera) {
        const wt = isIris ? 1.4 : 0.9
        wx += u * wt
        wy += v * wt
        wSum += wt
      }
    }
  }

  if (wSum < 25) return seed
  const snappedX = Math.max(seed.cx - 0.018, Math.min(seed.cx + 0.018, wx / wSum))
  const snappedY = Math.max(seed.cy - 0.016, Math.min(seed.cy + 0.016, wy / wSum))
  return { ...seed, cx: snappedX, cy: snappedY }
}

/** Sample faithful natural eyelid skin tone directly above a tilted eye's upper crease (ignoring dark brow/lash hairs) */
function sampleTiltedLidTone(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  aspect: number,
  eye: TiltedAlmondMask
): LidTone {
  const sinT = Math.sin(eye.tilt)
  const cosT = Math.cos(eye.tilt)
  const upOff = eye.ryTop + 0.015
  const centerU = eye.cx + (sinT * upOff) / aspect
  const centerV = eye.cy - cosT * upOff

  let sr = 0
  let sg = 0
  let sb = 0
  let count = 0
  const cx = Math.round(centerU * w)
  const cy = Math.round(centerV * h)
  const hw = Math.max(4, Math.round((eye.rx * w * 0.55) / aspect))
  const hh = Math.max(2, Math.round(h * 0.008))

  for (let dy = -hh; dy <= hh; dy++) {
    for (let dx = -hw; dx <= hw; dx++) {
      const px = Math.max(0, Math.min(w - 1, cx + dx))
      const py = Math.max(0, Math.min(h - 1, cy + dy))
      const idx = (py * w + px) * 4
      const rr = data[idx]
      const gg = data[idx + 1]
      const bb = data[idx + 2]
      const lum = 0.2126 * rr + 0.7152 * gg + 0.0722 * bb
      if (lum > 52 && lum < 236) {
        sr += rr
        sg += gg
        sb += bb
        count++
      }
    }
  }
  if (count === 0) return { r: 172, g: 132, b: 108 }
  return {
    r: Math.round(sr / count),
    g: Math.round(sg / count),
    b: Math.round(sb / count),
  }
}

/**
 * Load offscreen portrait 100% faithfully as-is — ZERO contrast boost, ZERO sharpening,
 * ZERO gamma darkening or saturation shift — and snap tilted almond eye masks to her eyes.
 */
function preparePortrait(img: HTMLImageElement): PreparedPortrait {
  const iw = img.naturalWidth || 1215
  const ih = img.naturalHeight || 1600
  const aspect = iw / ih
  const W = 600
  const H = Math.round(W / aspect)

  const canvas = document.createElement('canvas')
  canvas.width = W
  canvas.height = H
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(img, 0, 0, iw, ih, 0, 0, W, H)

  const srcData = new Uint8ClampedArray(ctx.getImageData(0, 0, W, H).data)

  // Tight almond eye seeds matched directly to image_d443c549.png (~18° clockwise tilt), refined by local iris+sclera snap
  const leftSeed: TiltedAlmondMask = {
    cx: 0.380,
    cy: 0.335,
    rx: 0.050 * aspect,
    ryTop: 0.023,
    ryBot: 0.020,
    tilt: 0.314,
  }
  const rightSeed: TiltedAlmondMask = {
    cx: 0.580,
    cy: 0.405,
    rx: 0.055 * aspect,
    ryTop: 0.023,
    ryBot: 0.020,
    tilt: 0.314,
  }

  const leftEye = snapEyeOpening(srcData, W, H, aspect, leftSeed)
  const rightEye = snapEyeOpening(srcData, W, H, aspect, rightSeed)
  const leftLid = sampleTiltedLidTone(srcData, W, H, aspect, leftEye)
  const rightLid = sampleTiltedLidTone(srcData, W, H, aspect, rightEye)

  return { src: canvas, srcW: W, srcH: H, srcData, aspect, leftEye, rightEye, leftLid, rightLid }
}

/** Silky smooth-feathered hair motion weight (0% on roots, face, brows, bindi, smile, jhumka, neck & kurti) */
function computeHairWeight(u: number, v: number, r: number, g: number, b: number, aspect: number): number {
  if (r < 12 && g < 12 && b < 12) return 0

  const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255
  const maxC = Math.max(r, g, b)
  const minC = Math.min(r, g, b)
  const sat = maxC > 0 ? (maxC - minC) / maxC : 0

  // Wide, silky-feathered 0% protection over face, forehead hairline, eyes, brows, bindi, nose, cheeks, smile & neck
  const fCos = Math.cos(0.314)
  const fSin = Math.sin(0.314)
  const fox = (u - 0.470) * aspect
  const foy = v - 0.398
  const flx = (fox * fCos + foy * fSin) / 0.172
  const fly = (-fox * fSin + foy * fCos) / 0.242
  const outsideFace = smoothstep(0.95, 1.56, flx * flx + fly * fly)
  if (outsideFace <= 0.001) return 0

  // Soft protection over silver jhumka earring & ear
  const eDist = Math.hypot((u - 0.665) * aspect, v - 0.545)
  const outsideEarring = smoothstep(0.058, 0.104, eDist)
  if (outsideEarring <= 0.001) return 0

  // Smooth protection over bright white embroidery & saturated dark-green kurti fabric (no hard tearing seam)
  const whiteMask = v > 0.58 ? smoothstep(0.42, 0.54, lum) * (1 - smoothstep(0.14, 0.26, sat)) : 0
  const greenMask =
    v > 0.54 ? smoothstep(4, 14, g - r) * smoothstep(1, 9, g - b) : 0
  const outsideKurti = (1 - whiteMask) * (1 - greenMask)
  if (outsideKurti <= 0.001) return 0

  // Taper smoothly to 0 at scalp/crown roots and build up generously into loose lower locks & outer edges
  const leftFlow =
    smoothstep(0.32, 0.58, v) *
    (1 - smoothstep(0.88, 1.0, v)) *
    (1 - smoothstep(0.24, 0.40, u))

  const lowerRightCascade =
    smoothstep(0.50, 0.78, v) *
    smoothstep(0.24, 0.44, u) *
    smoothstep(0.42, 0.74, Math.max(u - 0.22, v - 0.08))

  const crownCenterDist = Math.hypot((u - 0.56) * aspect, (v - 0.27) * 0.95)
  const crownHalo =
    (1 - smoothstep(0.34, 0.48, v)) *
    smoothstep(0.19, 0.31, crownCenterDist) *
    (1 - smoothstep(0.39, 0.49, crownCenterDist)) *
    smoothstep(0.10, 0.28, v) *
    0.48

  const leftSideWisp =
    smoothstep(0.18, 0.32, v) *
    (1 - smoothstep(0.46, 0.58, v)) *
    (1 - smoothstep(0.22, 0.32, u)) *
    0.58

  const rightOuterCurtain =
    smoothstep(0.20, 0.48, v) *
    smoothstep(0.64, 0.80, u) *
    smoothstep(0.26, 0.70, v) *
    0.96

  // Smooth root-to-tip amplification so loose lower strands billow far more naturally than scalp roots
  const rootToTip = 0.22 + 0.78 * smoothstep(0.16, 0.76, v)
  const region = Math.min(1, Math.max(leftFlow, lowerRightCascade, crownHalo, leftSideWisp, rightOuterCurtain))
  return region * rootToTip * outsideFace * outsideEarring * outsideKurti
}

/** Sub-pixel bilinear sample from faithful portrait source buffer using pixel coordinates (zero snapping) */
function sampleBilinearPx(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  sx: number,
  sy: number
): [number, number, number] {
  const cx = sx < 0 ? 0 : sx > w - 1.001 ? w - 1.001 : sx
  const cy = sy < 0 ? 0 : sy > h - 1.001 ? h - 1.001 : sy
  const x0 = cx | 0
  const y0 = cy | 0
  const tx = cx - x0
  const ty = cy - y0
  const i00 = (y0 * w + x0) * 4
  const i10 = i00 + 4
  const i01 = i00 + w * 4
  const i11 = i01 + 4
  const omtX = 1 - tx
  const omtY = 1 - ty
  const w00 = omtX * omtY
  const w10 = tx * omtY
  const w01 = omtX * ty
  const w11 = tx * ty
  return [
    data[i00] * w00 + data[i10] * w10 + data[i01] * w01 + data[i11] * w11,
    data[i00 + 1] * w00 + data[i10 + 1] * w10 + data[i01 + 1] * w01 + data[i11 + 1] * w11,
    data[i00 + 2] * w00 + data[i10 + 2] * w10 + data[i01 + 2] * w01 + data[i11 + 2] * w11,
  ]
}

/** Bilinear sample from faithful portrait source buffer (returns raw unmodified RGB) */
function sampleBilinear(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  u: number,
  v: number
): [number, number, number] {
  return sampleBilinearPx(data, w, h, u * (w - 1), v * (h - 1))
}

/**
 * Pre-render the portrait with natural unmodified RGB, zero horizontal black scanlines,
 * and a softly feathered ~72% full-color base pass under the face so her skin looks smooth,
 * warm, and luminous — never dark, blotchy, or burned.
 */
function buildPortraitCache(portrait: PreparedPortrait, boxW: number, boxH: number, dpr: number): PortraitCache {
  let artH = boxH
  let artW = artH * portrait.aspect
  if (artW > boxW) {
    artW = boxW
    artH = artW / portrait.aspect
  }

  // Tight, near-square cell ratio so rows touch cleanly with zero thick horizontal black gaps
  const cellH = boxW < 340 ? 2.6 : boxW < 480 ? 2.8 : 3.0
  const cellW = cellH * 0.80
  const cols = Math.max(100, Math.min(220, Math.floor(artW / cellW)))
  const rows = Math.max(130, Math.min(280, Math.round((cols * cellW) / portrait.aspect / cellH)))
  const drawW = cols * cellW
  const drawH = rows * cellH
  const offsetX = (boxW - drawW) * 0.5
  const offsetY = (boxH - drawH) * 0.5
  const fontSize = cellH * 1.24

  const staticCanvas = document.createElement('canvas')
  staticCanvas.width = Math.max(1, Math.round(boxW * dpr))
  staticCanvas.height = Math.max(1, Math.round(boxH * dpr))
  const sCtx = staticCanvas.getContext('2d', { alpha: false })!
  sCtx.setTransform(dpr, 0, 0, dpr, 0, 0)
  sCtx.fillStyle = '#000000'
  sCtx.fillRect(0, 0, boxW, boxH)

  // 1) Gentle full-silhouette base pass (28% opacity) so pure black background stays #000000
  //    while hair, neck, jaw & kurti never suffer dark horizontal scanlines or quadratic shadow crush.
  sCtx.save()
  sCtx.imageSmoothingEnabled = true
  sCtx.imageSmoothingQuality = 'high'
  sCtx.globalAlpha = 0.28
  sCtx.drawImage(portrait.src, offsetX, offsetY, drawW, drawH)
  sCtx.restore()

  // 2) Softly feathered full-color base pass strictly inside the face oval (~74% net opacity over skin)
  const faceW = Math.max(1, Math.round(drawW * dpr))
  const faceH = Math.max(1, Math.round(drawH * dpr))
  const faceBase = document.createElement('canvas')
  faceBase.width = faceW
  faceBase.height = faceH
  const fCtx = faceBase.getContext('2d')!
  fCtx.imageSmoothingEnabled = true
  fCtx.imageSmoothingQuality = 'high'
  fCtx.drawImage(portrait.src, 0, 0, faceW, faceH)

  fCtx.globalCompositeOperation = 'destination-in'
  fCtx.save()
  fCtx.translate(faceW * 0.470, faceH * 0.398)
  fCtx.rotate(0.314)
  fCtx.scale(faceW * 0.200, faceH * 0.258)
  const maskGrad = fCtx.createRadialGradient(0, 0, 0.54, 0, 0, 1.0)
  // Combined over 0.28 base: 0.28 + 0.72 * 0.64 ≈ 0.74 net opacity across forehead/cheeks/nose/chin/lips
  maskGrad.addColorStop(0.0, 'rgba(0,0,0,0.64)')
  maskGrad.addColorStop(0.70, 'rgba(0,0,0,0.56)')
  maskGrad.addColorStop(1.0, 'rgba(0,0,0,0)')
  fCtx.fillStyle = maskGrad
  fCtx.beginPath()
  fCtx.arc(0, 0, 1.0, 0, Math.PI * 2)
  fCtx.fill()
  fCtx.restore()
  fCtx.globalCompositeOperation = 'source-over'

  sCtx.drawImage(faceBase, offsetX, offsetY, drawW, drawH)

  sCtx.font = `700 ${fontSize}px ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace`
  sCtx.textAlign = 'center'
  sCtx.textBaseline = 'middle'

  const rampMax = RAMP.length - 1
  const skinRampMax = SKIN_RAMP.length - 1
  const hairCells: HairCellEntry[] = []
  const eyeCells: EyeCellEntry[] = []

  const eyeMasks: TiltedAlmondMask[] = [portrait.leftEye, portrait.rightEye]
  const eyeTrig = eyeMasks.map((m) => ({ cosT: Math.cos(m.tilt), sinT: Math.sin(m.tilt) }))

  for (let r = 0; r < rows; r++) {
    const v = (r + 0.5) / rows
    const py = offsetY + (r + 0.5) * cellH

    for (let c = 0; c < cols; c++) {
      const u = (c + 0.5) / cols
      const px = offsetX + (c + 0.5) * cellW

      const [rawR, rawG, rawB] = sampleBilinear(portrait.srcData, portrait.srcW, portrait.srcH, u, v)

      // Check tilted almond eye membership once during cache build
      for (let ei = 0; ei < 2; ei++) {
        const m = eyeMasks[ei]
        const { cosT, sinT } = eyeTrig[ei]
        const ox = (u - m.cx) * portrait.aspect
        const oy = v - m.cy
        const lx = ox * cosT + oy * sinT
        const ly = -ox * sinT + oy * cosT
        const dx = lx / m.rx
        if (Math.abs(dx) < 1.0) {
          const arch = Math.pow(Math.max(0, 1 - dx * dx), 0.74)
          const topY = -m.ryTop * arch
          const botY = m.ryBot * arch
          if (ly >= topY && ly <= botY && botY > topY) {
            eyeCells.push({ c, r, px, py, eyeIdx: ei as 0 | 1, dx, ly, topY, botY })
          }
        }
      }

      // Skip true pure-black background outside her silhouette (preserves all dark hair strands!)
      if (rawR < 8 && rawG < 8 && rawB < 8) continue

      const rr = Math.round(rawR)
      const gg = Math.round(rawG)
      const bb = Math.round(rawB)
      const lum = (0.2126 * rawR + 0.7152 * rawG + 0.0722 * rawB) / 255

      const skinMask = computeFaceSkinMask(u, v, portrait.aspect)
      const featureMask =
        skinMask > 0.01
          ? computeFeatureSharpnessMask(u, v, portrait.aspect, portrait.leftEye, portrait.rightEye)
          : 0
      const smoothSkin = skinMask * (1 - featureMask)

      // Use delicate even-coverage ASCII glyphs on smooth skin; full graded ramp on eyes, brows, bindi, smile, hair & kurti
      const ch =
        smoothSkin > 0.45
          ? SKIN_RAMP[Math.min(skinRampMax, Math.max(0, Math.floor(lum * skinRampMax)))]
          : RAMP[Math.min(rampMax, Math.max(0, Math.floor(lum * rampMax)))]

      if (ch !== ' ') {
        // Gentle, refined opacity over smooth skin so exact true RGB reads naturally without blotches or burn
        const glyphAlpha = 0.92 - smoothSkin * 0.42
        sCtx.fillStyle = `rgba(${rr},${gg},${bb},${glyphAlpha.toFixed(2)})`
        sCtx.fillText(ch, px, py)
      }

      // Collect active loose-hair cells with exact float source coords & base RGB fallback (zero black gaps!)
      const hw = computeHairWeight(u, v, rawR, rawG, rawB, portrait.aspect)
      if (hw > 0.015) {
        hairCells.push({
          c,
          r,
          u,
          v,
          srcX: u * (portrait.srcW - 1),
          srcY: v * (portrait.srcH - 1),
          px,
          py,
          baseR: rawR,
          baseG: rawG,
          baseB: rawB,
          weight: hw,
        })
      }
    }
  }

  return { cols, rows, cellW, cellH, offsetX, offsetY, fontSize, staticCanvas, hairCells, eyeCells }
}

export default function AsciiPortraitOverlay() {
  const portraitOpen = useValley((s) => s.portraitOpen)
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
  const frameRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const portraitRef = useRef<PreparedPortrait | null>(null)
  const cacheRef = useRef<{ w: number; h: number; dpr: number; cache: PortraitCache | null }>({
    w: 0,
    h: 0,
    dpr: 1,
    cache: null,
  })

  // Preload & process portrait once on mount
  useEffect(() => {
    let cancelled = false
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => {
      if (cancelled) return
      portraitRef.current = preparePortrait(img)
      cacheRef.current = { w: 0, h: 0, dpr: 1, cache: null }
    }
    img.src = PORTRAIT_URL
    return () => {
      cancelled = true
    }
  }, [])

  // Pause garden inputs and close cleanly on Escape back to the locked swing view
  useEffect(() => {
    live.portraitOpen = portraitOpen
    if (!portraitOpen) return
    live.move.x = 0
    live.move.y = 0
    live.look.x = 0
    live.look.y = 0
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        set({ portraitOpen: false })
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      live.portraitOpen = false
    }
  }, [portraitOpen, set])

  // Blit natural faithful ASCII portrait + zero-black-gap waving hair + upper-eyelid-only tilted blink
  useEffect(() => {
    if (!portraitOpen) return
    const frameEl = frameRef.current
    const canvas = canvasRef.current
    if (!frameEl || !canvas) return
    const ctx = canvas.getContext('2d', { alpha: false })
    if (!ctx) return

    let rafId = 0
    type BlinkState = 'open' | 'closing' | 'closed' | 'opening'
    let state: BlinkState = 'open'
    let phaseTime = 0
    let lastNow = performance.now()
    let dpr = Math.min(window.devicePixelRatio || 1, 2)
    let boxW = Math.max(1, Math.round(frameEl.clientWidth))
    let boxH = Math.max(1, Math.round(frameEl.clientHeight))

    const syncSize = () => {
      dpr = Math.min(window.devicePixelRatio || 1, 2)
      const rect = frameEl.getBoundingClientRect()
      boxW = Math.max(1, Math.round(rect.width))
      boxH = Math.max(1, Math.round(rect.height))
      canvas.width = Math.max(1, Math.round(boxW * dpr))
      canvas.height = Math.max(1, Math.round(boxH * dpr))
      canvas.style.width = `${boxW}px`
      canvas.style.height = `${boxH}px`
      cacheRef.current = { w: 0, h: 0, dpr, cache: null }
    }

    syncSize()
    window.addEventListener('resize', syncSize)
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncSize) : null
    ro?.observe(frameEl)

    const rampMax = RAMP.length - 1

    const frame = (now: number) => {
      rafId = requestAnimationFrame(frame)
      const dt = Math.min(50, Math.max(0, now - lastNow))
      lastNow = now

      const portrait = portraitRef.current
      if (!portrait) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
        ctx.fillStyle = '#000000'
        ctx.fillRect(0, 0, boxW, boxH)
        return
      }

      if (
        cacheRef.current.w !== boxW ||
        cacheRef.current.h !== boxH ||
        cacheRef.current.dpr !== dpr ||
        !cacheRef.current.cache
      ) {
        cacheRef.current = { w: boxW, h: boxH, dpr, cache: buildPortraitCache(portrait, boxW, boxH, dpr) }
      }
      const cache = cacheRef.current.cache!
      const { cellW, cellH, fontSize, staticCanvas, hairCells, eyeCells } = cache

      // Deterministic single-blink state machine (~4.5s open -> 130ms close -> 50ms hold -> 180ms open)
      phaseTime += dt
      let blink = 0
      if (state === 'open') {
        blink = 0
        if (phaseTime >= OPEN_HOLD_MS) {
          state = 'closing'
          phaseTime = 0
        }
      } else if (state === 'closing') {
        const p = Math.min(1, phaseTime / CLOSE_MS)
        blink = p * p * p
        if (p >= 1) {
          blink = 1
          state = 'closed'
          phaseTime = 0
        }
      } else if (state === 'closed') {
        blink = 1
        if (phaseTime >= CLOSED_HOLD_MS) {
          state = 'opening'
          phaseTime = 0
        }
      } else {
        const p = Math.min(1, phaseTime / OPEN_MS)
        blink = Math.pow(1 - p, 3)
        if (p >= 1) {
          blink = 0
          state = 'open'
          phaseTime = 0
        }
      }

      // 1) Blit the full solid undisplaced portrait underneath (faithful natural tones, zero scanlines)
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.drawImage(staticCanvas, 0, 0)

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.font = `700 ${fontSize}px ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace`
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'

      // 2) Silky sub-pixel bilinear waving hair with layered downward traveling-wave breeze physics
      //    (~2.6x stronger flow toward loose lower locks, zero snapping, zero black gaps)
      const timeSec = now * 0.001
      const gust = 0.65 + 0.35 * Math.sin(timeSec * 0.55)
      const maxDispPx = 10.2
      const padW = cellW * 0.58
      const padH = cellH * 0.58
      const srcData = portrait.srcData
      const srcW = portrait.srcW
      const srcH = portrait.srcH

      for (let i = 0; i < hairCells.length; i++) {
        const hc = hairCells[i]
        const x = hc.srcX
        const y = hc.srcY

        // Layered organic breeze: primary sweeping gust traveling crown -> tips + secondary strand ripples
        const wPrimary = Math.sin(timeSec * 1.4 - y * 0.025 + x * 0.008) * gust
        const wSecondary = Math.sin(timeSec * 2.8 - y * 0.06 + x * 0.03) * (0.38 + 0.14 * gust)
        const amp = hc.weight * maxDispPx
        const dxSrc = (wPrimary + wSecondary * 0.52) * amp
        // Subtle vertical float/lift (~17% of horizontal sweep) so hair tips lift softly on gusts
        const dySrc =
          (Math.sin(timeSec * 1.4 - y * 0.025 + x * 0.008 + 0.85) * 0.17 - Math.abs(wPrimary) * 0.06) * amp

        // Continuous sub-pixel bilinear sampling at (srcX - dx, srcY - dy) — zero Math.round/Math.floor snapping
        const [sr, sg, sb] = sampleBilinearPx(srcData, srcW, srcH, x - dxSrc, y - dySrc)

        // Smooth background-leak guard & kurti/embroidery guard: softly fall back to base hair pixel
        // instead of popping off/on or exposing pure-black gaps underneath moving strands.
        const sMax = Math.max(sr, sg, sb)
        const bgFade = smoothstep(10, 22, sMax)
        const sLum = (0.2126 * sr + 0.7152 * sg + 0.0722 * sb) / 255
        const sSat = sMax > 0 ? (sMax - Math.min(sr, sg, sb)) / sMax : 0
        const whiteGuard = hc.v > 0.58 ? smoothstep(0.42, 0.54, sLum) * (1 - smoothstep(0.14, 0.26, sSat)) : 0
        const greenGuard = hc.v > 0.54 ? smoothstep(4, 14, sg - sr) * smoothstep(1, 9, sg - sb) : 0
        const blendK = bgFade * (1 - whiteGuard) * (1 - greenGuard)

        const fr = hc.baseR + (sr - hc.baseR) * blendK
        const fg = hc.baseG + (sg - hc.baseG) * blendK
        const fb = hc.baseB + (sb - hc.baseB) * blendK
        const fLum = (0.2126 * fr + 0.7152 * fg + 0.0722 * fb) / 255
        const charIdx = Math.min(rampMax, Math.max(0, Math.floor(fLum * rampMax)))
        const ch = RAMP[charIdx]

        // Seamless solid backing matching the static silhouette (28% raw RGB) so zero dark gaps appear
        ctx.fillStyle = `rgb(${Math.round(fr * 0.28)},${Math.round(fg * 0.28)},${Math.round(fb * 0.28)})`
        ctx.fillRect(hc.px - padW, hc.py - padH, padW * 2, padH * 2)
        if (ch !== ' ') {
          ctx.fillStyle = `rgba(${Math.round(fr)},${Math.round(fg)},${Math.round(fb)},0.92)`
          ctx.fillText(ch, hc.px, hc.py)
        }
      }

      // 3) Upper-eyelid-only tilted blink blended smoothly onto the luminous natural skin tone
      if (blink > 0.004) {
        for (let i = 0; i < eyeCells.length; i++) {
          const ec = eyeCells[i]
          const upperLidY = ec.topY + (ec.botY - ec.topY) * blink
          if (ec.ly > upperLidY) continue

          const lid = ec.eyeIdx === 0 ? portrait.leftLid : portrait.rightLid
          const mask = ec.eyeIdx === 0 ? portrait.leftEye : portrait.rightEye
          const edgeDist = upperLidY - ec.ly
          const lashThickness = Math.max(0.0038, mask.ryTop * 0.28)
          const isLash = edgeDist < lashThickness && Math.abs(ec.dx) < 0.96
          const shade = 0.90 + 0.10 * Math.sin(((ec.ly - ec.topY) / Math.max(0.001, ec.botY - ec.topY)) * Math.PI)

          // Match the natural ~76% skin base opacity (zero harsh dark eyelid smudge!)
          const br = Math.round(lid.r * shade * 0.78)
          const bg = Math.round(lid.g * shade * 0.78)
          const bb = Math.round(lid.b * shade * 0.78)
          ctx.fillStyle = `rgb(${br},${bg},${bb})`
          ctx.fillRect(ec.px - padW, ec.py - padH, padW * 2, padH * 2)

          if (isLash) {
            const ch = LASH_CHARS[(ec.c + ec.r) % LASH_CHARS.length]
            ctx.fillStyle = 'rgb(28,20,18)'
            ctx.fillText(ch, ec.px, ec.py)
          } else {
            const sr = Math.round(lid.r * shade)
            const sg = Math.round(lid.g * shade)
            const sb = Math.round(lid.b * shade)
            const ch = LID_CHARS[(ec.c * 3 + ec.r * 5) % LID_CHARS.length]
            ctx.fillStyle = `rgba(${sr},${sg},${sb},0.55)`
            ctx.fillText(ch, ec.px, ec.py)
          }
        }
      }
    }

    rafId = requestAnimationFrame(frame)
    return () => {
      cancelAnimationFrame(rafId)
      window.removeEventListener('resize', syncSize)
      ro?.disconnect()
    }
  }, [portraitOpen])

  return (
    <div
      className={`eyes-overlay portrait-overlay ${portraitOpen ? 'on' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-hidden={!portraitOpen}
      aria-label="Portrait in the dark"
    >
      <div className="portrait-stage">
        <div ref={frameRef} className="portrait-frame">
          <canvas ref={canvasRef} className="portrait-canvas" />
        </div>
        <p className="portrait-note">
          {HEARTFELT_PARAGRAPH}
          <span className="portrait-signature">{SIGNATURE_LINE}</span>
        </p>
      </div>
      <div className="eyes-actions">
        <button
          className="eyes-close"
          data-sound-toggle="true"
          onClick={toggleSound}
          aria-pressed={sound}
          aria-label={sound ? 'Mute music' : 'Unmute music'}
          title={sound ? 'Mute music' : 'Unmute music'}
          tabIndex={portraitOpen ? 0 : -1}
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
          onClick={() => set({ portraitOpen: false })}
          aria-label="Close"
          title="Close"
          tabIndex={portraitOpen ? 0 : -1}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M6 6l12 12M18 6L6 18" fill="none" />
          </svg>
        </button>
      </div>
    </div>
  )
}
