import { useEffect, useMemo, useRef } from 'react'
import { useFrame, useThree } from '@react-three/fiber'
import * as THREE from 'three'
import { tod, MOON, NIGHT_TINT, sm } from '../night/tod'
import { heightAt, groundColor, rng, PATH, distToPathFast, driftAt, DETAIL_BAND } from './terrain'
import { windUniforms, windGLSL } from '../shaders/wind'

// golden hour: a low sun ahead and to the left of the walk, so flowers are backlit like the reference photos
export const SUN_INITIAL = new THREE.Vector3(-0.5, 0.2, -0.84).normalize()
export const SUN = SUN_INITIAL.clone()
export const FOG_INITIAL_COLOR = new THREE.Color('#e9c59a')
export const FOG = { color: FOG_INITIAL_COLOR.clone(), near: 18, far: 230 }
const fogNear = FOG.near.toFixed(1), fogFar = FOG.far.toFixed(1)

/** pixels per world unit at distance 1 — keeps sprite sizes physically correct on any screen */
export const spriteUniforms = { uScale: { value: 600 }, uFog: { value: FOG.color } }
export function SpriteScale() {
  const { size, camera, viewport } = useThree()
  useFrame(() => {
    const fov = (camera as THREE.PerspectiveCamera).fov || 55
    spriteUniforms.uScale.value = (size.height * viewport.dpr) / (2 * Math.tan((fov * Math.PI) / 360))
  })
  return null
}

/* ---------------------------------------------------------------- ground */
export function Terrain() {
  const geo = useMemo(() => {
    const g = new THREE.PlaneGeometry(700, 700, 260, 260)
    g.rotateX(-Math.PI / 2)
    g.translate(0, 0, -25)
    const p = g.attributes.position, col = new Float32Array(p.count * 3), c = new THREE.Color()
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i), z = p.getZ(i), h = heightAt(x, z)
      p.setY(i, h)
      groundColor(x, z, h, c).toArray(col, i * 3)
    }
    g.setAttribute('color', new THREE.BufferAttribute(col, 3))
    g.computeVertexNormals()
    return g
  }, [])
  return (
    <mesh geometry={geo} receiveShadow>
      <meshStandardMaterial vertexColors roughness={1} metalness={0} />
    </mesh>
  )
}

/* ---------------------------------------------------------------- grass between the flowers */
const grassVert = /* glsl */ `
  ${windGLSL}
  attribute vec4 aOffset;
  attribute vec3 aShape;
  varying float vK; varying float vSeed; varying float vFog; varying float vLight; varying float vBack;
  uniform vec3 uSun;
  void main() {
    float k = position.y;
    vec3 p = vec3(position.x * aShape.y * (1.0 - k * 0.85), k * aShape.x, 0.0);
    float c = cos(aOffset.w), s = sin(aOffset.w);
    p = vec3(c * p.x - s * p.z, p.y, s * p.x + c * p.z);
    vec3 wp = aOffset.xyz + p;
    float flex = 0.5 * aShape.x;
    vec2 off = windAt(aOffset.xz, k, flex, uTime) + pointerPush(aOffset.xz, k, flex * 1.8);
    wp.xz += off;
    wp.y -= dot(off, off) * 0.5;
    vK = k; vSeed = aShape.z;
    vec3 n = normalize(vec3(-s, 0.35, c));
    vLight = 0.55 + 0.45 * abs(dot(n, uSun));
    vBack = pow(max(dot(normalize(wp - cameraPosition), uSun), 0.0), 5.0) * k;
    vec4 mv = viewMatrix * vec4(wp, 1.0);
    vFog = smoothstep(${fogNear}, ${fogFar}, -mv.z);
    gl_Position = projectionMatrix * mv;
  }
`
const grassFrag = /* glsl */ `
  varying float vK; varying float vSeed; varying float vFog; varying float vLight; varying float vBack;
  uniform vec3 uFog;
  void main() {
    vec3 base = mix(vec3(0.06, 0.2, 0.04), vec3(0.14, 0.34, 0.07), vSeed);
    vec3 tip = mix(vec3(0.42, 0.68, 0.2), vec3(0.64, 0.76, 0.3), vSeed * vSeed);
    vec3 col = pow(mix(base, tip, pow(max(vK, 0.0), 0.9)), vec3(2.2)) * vLight;
    col += vec3(0.75, 0.62, 0.22) * vBack * 0.9;
    gl_FragColor = vec4(mix(col, uFog, vFog), 1.0);
  }
`
export function Grass({ count = 140000 }: { count?: number }) {
  const mesh = useMemo(() => {
    const blade = new THREE.BufferGeometry()
    const segs = 4, pos: number[] = [], idx: number[] = []
    for (let i = 0; i <= segs; i++) {
      const k = i / segs
      pos.push(-0.5, k, 0, 0.5, k, 0)
      if (i < segs) idx.push(i * 2, i * 2 + 1, i * 2 + 2, i * 2 + 1, i * 2 + 3, i * 2 + 2)
    }
    pos.push(0, 1.04, 0)
    idx.push(segs * 2, segs * 2 + 1, segs * 2 + 2)
    blade.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3))
    blade.setIndex(idx)
    const g = new THREE.InstancedBufferGeometry()
    g.index = blade.index
    g.attributes = blade.attributes
    const R = rng(31)
    const off = new Float32Array(count * 4), shp = new Float32Array(count * 3)
    let n = 0
    for (let tries = 0; n < count && tries < count * 4; tries++) {
      const pp = PATH.getPointAt(R())
      const x = pp.x + (R() - 0.5) * 2 * (DETAIL_BAND + 3), z = pp.z + (R() - 0.5) * 3
      off.set([x, heightAt(x, z) - 0.02, z, R() * Math.PI], n * 4)
      shp.set([0.14 + R() * 0.26, 0.03 + R() * 0.022, R()], n * 3)
      n++
    }
    g.setAttribute('aOffset', new THREE.InstancedBufferAttribute(off, 4))
    g.setAttribute('aShape', new THREE.InstancedBufferAttribute(shp, 3))
    g.instanceCount = n
    const mat = new THREE.ShaderMaterial({
      vertexShader: grassVert, fragmentShader: grassFrag, side: THREE.DoubleSide,
      uniforms: { ...windUniforms, uSun: { value: SUN }, uFog: { value: FOG.color } },
    })
    const m = new THREE.Mesh(g, mat)
    m.frustumCulled = false
    return m
  }, [count])
  return <primitive object={mesh} />
}

/* ---------------------------------------------------------------- point-sprite flowers in a 3D volume */
const spriteFlowerVert = /* glsl */ `
  ${windGLSL}
  uniform float uScale;
  attribute vec3 aCol, aCentre;
  attribute vec4 aShape;
  attribute float aStem;
  varying vec3 vCol, vCentre; varying vec3 vShape; varying float vFog; varying float vGlow;
  void main() {
    vec3 p = position;
    vec2 root = p.xz;
    float k = clamp(aStem / 1.2, 0.2, 1.2);
    vec2 off = windAt(root, k, 0.16 * aStem, uTime) + pointerPush(root, k, 0.35 * aStem);
    p.xz += off;
    vec4 mv = viewMatrix * vec4(p, 1.0);
    float d = -mv.z;
    gl_PointSize = clamp(aShape.x * uScale / d, 0.0, 180.0);
    if (gl_PointSize < 1.2) gl_PointSize = d > 300.0 ? 0.0 : 1.2;
    vFog = smoothstep(${fogNear}, ${fogFar}, d);
    vGlow = uPointerOn * smoothstep(2.4, 0.0, length(root - uPointer.xz));
    vCol = aCol; vCentre = aCentre; vShape = aShape.yzw;
    gl_Position = projectionMatrix * mv;
  }
`
const spriteFlowerFrag = /* glsl */ `
  uniform vec3 uFog;
  varying vec3 vCol, vCentre; varying vec3 vShape; varying float vFog; varying float vGlow;
  void main() {
    vec2 q = gl_PointCoord * 2.0 - 1.0;
    q.y = -q.y;
    float r = length(q);
    float a = atan(q.y, q.x) + vShape.z;
    float n = vShape.x;
    float lobe = pow(abs(cos(a * n * 0.5)), vShape.y);
    float edge = 0.32 + 0.68 * lobe;
    if (r > edge) discard;
    float centreR = 0.26;
    vec3 c;
    if (r < centreR) {
      c = vCentre * (0.75 + 0.5 * (1.0 - r / centreR));
    } else {
      float t = (r - centreR) / (edge - centreR);
      c = vCol * (0.62 + 0.5 * t) * (0.85 + 0.15 * lobe);
      c *= 1.0 - 0.25 * smoothstep(0.85, 1.0, r / edge);
    }
    c *= 1.0 + vGlow * 0.4;
    gl_FragColor = vec4(mix(c, uFog, vFog), 1.0);
  }
`
const SPRITE_SPECIES = [
  { cols: ['#e3361c', '#b5141c', '#f0643c', '#f4a07c'], centre: '#24121a', n: 4, round: 0.6, size: [0.12, 0.2], stem: [0.6, 1.0], w: 1 },
  { cols: ['#f07aa0', '#ff9cc0', '#e2557e'], centre: '#c03a60', n: 10, round: 0.9, size: [0.1, 0.16], stem: [0.5, 0.9], w: 0.8 },
  { cols: ['#fbfbf4'], centre: '#f2c21b', n: 16, round: 2.5, size: [0.08, 0.13], stem: [0.35, 0.7], w: 1 },
  { cols: ['#ffc21a'], centre: '#3a2210', n: 18, round: 3.0, size: [0.2, 0.34], stem: [1.1, 1.5], w: 0.45 },
  { cols: ['#8a6ad2', '#7a5ac8'], centre: '#6a4ab8', n: 8, round: 4, size: [0.06, 0.1], stem: [0.5, 1.0], w: 0.9 },
  { cols: ['#3f68e0', '#5a7fe8'], centre: '#3a2a7a', n: 9, round: 1.8, size: [0.07, 0.11], stem: [0.45, 0.8], w: 0.8 },
  { cols: ['#f4a2c8', '#c8175e', '#f6f0ec', '#c792e0'], centre: '#f2b81c', n: 8, round: 0.8, size: [0.1, 0.16], stem: [0.7, 1.2], w: 0.9 },
  { cols: ['#f4921a', '#f7a81e'], centre: '#e07a10', n: 14, round: 0.7, size: [0.08, 0.12], stem: [0.35, 0.6], w: 0.8 },
  { cols: ['#ffffff', '#fff4e0'], centre: '#f2e8c0', n: 6, round: 0.7, size: [0.08, 0.12], stem: [0.5, 0.8], w: 0.6 },
  { cols: ['#6a3fc8', '#8050d8'], centre: '#f2c23a', n: 6, round: 1.0, size: [0.1, 0.14], stem: [0.6, 0.95], w: 0.6 },
  { cols: ['#ffe14a', '#ff9ec8', '#9fc4ff', '#c79cff', '#ffffff'], centre: '#f0b020', n: 5, round: 0.8, size: [0.04, 0.07], stem: [0.2, 0.4], w: 1.4 },
]
const DRIFT_TO_SPECIES = [0, 1, 4, 3, 2, 5, 6, 7]

export function SpriteFlowers({ count = 360000 }: { count?: number }) {
  const pts = useMemo(() => {
    const R = rng(55)
    const cols = SPRITE_SPECIES.map((s) => s.cols.map((h) => new THREE.Color(h)))
    const pos = new Float32Array(count * 3), col = new Float32Array(count * 3), cen = new Float32Array(count * 3)
    const shape = new Float32Array(count * 4), stem = new Float32Array(count)
    const wsum = SPRITE_SPECIES.reduce((a, s) => a + s.w, 0)
    let n = 0
    for (let tries = 0; n < count && tries < count * 4; tries++) {
      const ang = R() * Math.PI * 2, rad = 1.5 + Math.pow(R(), 2.1) * 300
      const base = PATH.getPointAt(R())
      const x = base.x + Math.cos(ang) * rad, z = base.z + Math.sin(ang) * rad
      const dp = distToPathFast(x, z)
      if (dp < 4) continue
      if (dp < 9 && R() < 0.6) continue
      const dr = driftAt(x, z)
      let si: number
      if (R() < 0.55 + 0.35 * dr.amount) si = DRIFT_TO_SPECIES[dr.idx]
      else {
        let t = R() * wsum
        si = 0
        while (t > SPRITE_SPECIES[si].w && si < SPRITE_SPECIES.length - 1) { t -= SPRITE_SPECIES[si].w; si++ }
      }
      if (si === 3 && dp < 22) si = 0
      const sp = SPRITE_SPECIES[si]
      const c = cols[si][Math.floor(R() * cols[si].length)].clone().multiplyScalar(0.85 + R() * 0.25)
      const ce = new THREE.Color(sp.centre)
      const st = (sp.stem[0] + R() * (sp.stem[1] - sp.stem[0])) * (si === 10 ? 1 : 1.25)
      pos.set([x, heightAt(x, z) + st, z], n * 3)
      col.set([c.r, c.g, c.b], n * 3)
      cen.set([ce.r, ce.g, ce.b], n * 3)
      shape.set([(sp.size[0] + R() * (sp.size[1] - sp.size[0])) * 1.6, sp.n, sp.round, R() * 6.28], n * 4)
      stem[n] = st
      n++
    }
    const g = new THREE.BufferGeometry()
    g.setAttribute('position', new THREE.BufferAttribute(pos.slice(0, n * 3), 3))
    g.setAttribute('aCol', new THREE.BufferAttribute(col.slice(0, n * 3), 3))
    g.setAttribute('aCentre', new THREE.BufferAttribute(cen.slice(0, n * 3), 3))
    g.setAttribute('aShape', new THREE.BufferAttribute(shape.slice(0, n * 4), 4))
    g.setAttribute('aStem', new THREE.BufferAttribute(stem.slice(0, n), 1))
    const mat = new THREE.ShaderMaterial({ vertexShader: spriteFlowerVert, fragmentShader: spriteFlowerFrag, uniforms: { ...windUniforms, ...spriteUniforms } })
    const p = new THREE.Points(g, mat)
    p.frustumCulled = false
    return p
  }, [count])
  return <primitive object={pts} />
}

/* ---------------------------------------------------------------- leaf sprites: foliage filling the volume */
const leafVert = /* glsl */ `
  ${windGLSL}
  uniform float uScale;
  attribute vec4 aLeaf;
  varying float vRot; varying float vShade; varying float vFog;
  void main() {
    vec3 p = position;
    float k = clamp(aLeaf.w / 0.8, 0.1, 1.0);
    p.xz += windAt(p.xz, k, 0.12, uTime) + pointerPush(p.xz, k, 0.25);
    vec4 mv = viewMatrix * vec4(p, 1.0);
    float d = -mv.z;
    gl_PointSize = d > 120.0 ? 0.0 : clamp(aLeaf.x * uScale / d, 0.0, 160.0);
    vRot = aLeaf.y + sin(uTime * 2.0 + p.x * 3.0) * 0.12;
    vShade = aLeaf.z;
    vFog = smoothstep(${fogNear}, ${fogFar}, d);
    gl_Position = projectionMatrix * mv;
  }
`
const leafFrag = /* glsl */ `
  uniform vec3 uFog;
  varying float vRot; varying float vShade; varying float vFog;
  void main() {
    vec2 q = gl_PointCoord * 2.0 - 1.0;
    float c = cos(vRot), s = sin(vRot);
    q = vec2(c * q.x - s * q.y, s * q.x + c * q.y);
    float w = 0.42 * (1.0 - q.y * q.y);
    if (abs(q.x) > w || abs(q.y) > 0.98) discard;
    vec3 dark = vec3(0.025, 0.12, 0.03), light = vec3(0.17, 0.42, 0.1);
    vec3 col = mix(dark, light, vShade) * (0.75 + 0.35 * (q.y * 0.5 + 0.5));
    col *= 1.0 - 0.35 * smoothstep(0.03, 0.0, abs(q.x));
    col *= 0.85 + 0.15 * (1.0 - abs(q.x) / w);
    gl_FragColor = vec4(mix(col, uFog, vFog), 1.0);
  }
`
export function LeafSprites({ count = 220000 }: { count?: number }) {
  const pts = useMemo(() => {
    const R = rng(77)
    const pos = new Float32Array(count * 3), leaf = new Float32Array(count * 4)
    let n = 0
    for (let tries = 0; n < count && tries < count * 3; tries++) {
      const ang = R() * Math.PI * 2, rad = 1.5 + Math.pow(R(), 1.5) * 90
      const base = PATH.getPointAt(R())
      const x = base.x + Math.cos(ang) * rad, z = base.z + Math.sin(ang) * rad
      if (distToPathFast(x, z) < 1.0) continue
      const h = 0.05 + Math.pow(R(), 1.4) * 0.75
      pos.set([x, heightAt(x, z) + h, z], n * 3)
      leaf.set([0.09 + R() * 0.16, R() * 6.28, R() * (0.4 + 0.6 * h), h], n * 4)
      n++
    }
    const g = new THREE.BufferGeometry()
    g.setAttribute('position', new THREE.BufferAttribute(pos.slice(0, n * 3), 3))
    g.setAttribute('aLeaf', new THREE.BufferAttribute(leaf.slice(0, n * 4), 4))
    const mat = new THREE.ShaderMaterial({ vertexShader: leafVert, fragmentShader: leafFrag, uniforms: { ...windUniforms, ...spriteUniforms } })
    const p = new THREE.Points(g, mat)
    p.frustumCulled = false
    return p
  }, [count])
  return <primitive object={pts} />
}

/* ---------------------------------------------------------------- sky and clouds */
const GALACTIC_AXIS = new THREE.Vector3(0.54, 0.64, -0.54).normalize()
const GALACTIC_U = new THREE.Vector3().crossVectors(GALACTIC_AXIS, new THREE.Vector3(0, 1, 0)).normalize()
const GALACTIC_V = new THREE.Vector3().crossVectors(GALACTIC_AXIS, GALACTIC_U).normalize()

function Starfield() {
  const ptsRef = useRef<THREE.Points>(null)

  const { geo, mat } = useMemo(() => {
    const R = rng(7741)
    const count = 10500
    const pos = new Float32Array(count * 3)
    const size = new Float32Array(count)
    const bright = new Float32Array(count)
    const phase = new Float32Array(count)
    const speed = new Float32Array(count)
    const color = new Float32Array(count * 3)

    // Authentic star color temperatures (RGB ratios)
    const temps = [
      [0.76, 0.88, 1.0],  // cool blue-white (O/B)
      [0.98, 0.99, 1.0],  // crisp pure white (A/F)
      [1.0, 0.94, 0.82],  // warm cream (G)
      [1.0, 0.83, 0.60],  // faint pale gold (K)
    ]
    const pickTemp = () => {
      const t = R()
      if (t < 0.26) return temps[0]
      if (t < 0.66) return temps[1]
      if (t < 0.88) return temps[2]
      return temps[3]
    }

    const dir = new THREE.Vector3()
    const radius = 920

    for (let i = 0; i < count; i++) {
      // 7,800 fine pinpoint background stars, 2,400 crisp mid-field stars, 300 sparse hero stars
      const isHero = i >= 10200
      const isMed = !isHero && i >= 7800
      const clusterInBand = !isHero && R() < (isMed ? 0.30 : 0.48)

      if (clusterInBand) {
        // Concentrate crisp micro-stars tightly along the Milky Way plane & slightly toward galactic core
        const lonRaw = R() * Math.PI * 2
        const lon = R() < 0.35 ? (R() + R() - 1.0) * 1.15 - 0.55 : lonRaw
        const lat = (R() + R() + R() - 1.5) * (isMed ? 0.20 : 0.16)
        dir.copy(GALACTIC_U).multiplyScalar(Math.cos(lon) * Math.cos(lat))
          .addScaledVector(GALACTIC_V, Math.sin(lon) * Math.cos(lat))
          .addScaledVector(GALACTIC_AXIS, Math.sin(lat))
          .normalize()
        if (dir.y < 0.0) dir.negate()
      } else {
        // Uniform full upper-hemisphere distribution
        const phi = R() * Math.PI * 2
        const cosT = R() * 1.02 - 0.02
        const sinT = Math.sqrt(Math.max(0, 1 - cosT * cosT))
        dir.set(Math.cos(phi) * sinT, cosT, Math.sin(phi) * sinT).normalize()
      }

      pos[i * 3] = dir.x * radius
      pos[i * 3 + 1] = dir.y * radius
      pos[i * 3 + 2] = dir.z * radius

      const tmp = pickTemp()
      // Razor-sharp astronomical pinpoints: 1-2px for 90%+, sparse 2.5-3.4px hero stars.
      // Luminance tuned around NightGrade's 1.0 knee & BELOW Bloom's 0.82 threshold except hero peaks.
      if (isHero) {
        const lum = 2.75 + R() * 0.85
        size[i] = 2.45 + R() * 0.95
        bright[i] = 0.88 + R() * 0.12
        color[i * 3] = tmp[0] * lum
        color[i * 3 + 1] = tmp[1] * lum
        color[i * 3 + 2] = tmp[2] * lum
        speed[i] = 0.55 + R() * 0.85
      } else if (isMed) {
        const lum = 1.95 + R() * 0.7
        size[i] = 1.45 + R() * 0.65
        bright[i] = 0.78 + R() * 0.22
        color[i * 3] = tmp[0] * lum
        color[i * 3 + 1] = tmp[1] * lum
        color[i * 3 + 2] = tmp[2] * lum
        speed[i] = 0.85 + R() * 1.4
      } else {
        const lum = (clusterInBand ? 1.42 : 1.32) + Math.pow(R(), 1.9) * 0.75
        size[i] = 1.0 + R() * 0.55
        bright[i] = (clusterInBand ? 0.70 : 0.62) + R() * 0.32
        color[i * 3] = tmp[0] * lum
        color[i * 3 + 1] = tmp[1] * lum
        color[i * 3 + 2] = tmp[2] * lum
        speed[i] = 1.0 + R() * 2.1
      }
      phase[i] = R() * Math.PI * 2
    }

    const g = new THREE.BufferGeometry()
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3))
    g.setAttribute('aSize', new THREE.BufferAttribute(size, 1))
    g.setAttribute('aBright', new THREE.BufferAttribute(bright, 1))
    g.setAttribute('aPhase', new THREE.BufferAttribute(phase, 1))
    g.setAttribute('aSpeed', new THREE.BufferAttribute(speed, 1))
    g.setAttribute('aColor', new THREE.BufferAttribute(color, 3))

    const m = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.AdditiveBlending,
      fog: false,
      toneMapped: false,
      uniforms: {
        uTime: windUniforms.uTime,
        uNight: tod.uNight,
        uMoon: { value: MOON },
        uPx: { value: Math.min(window.devicePixelRatio || 1, 2) },
      },
      vertexShader: /* glsl */ `
        attribute float aSize;
        attribute float aBright;
        attribute float aPhase;
        attribute float aSpeed;
        attribute vec3 aColor;
        uniform float uTime, uNight, uPx;
        uniform vec3 uMoon;
        varying vec3 vColor;
        varying float vAlpha;
        void main() {
          vec3 dir = normalize(position);
          float hor = smoothstep(0.015, 0.24, dir.y);
          // Subtle brightness-only scintillation (never pulsing size into blurry blobs)
          float twAmp = mix(0.22, 0.09, smoothstep(0.75, 1.0, aBright));
          float twinkle = (1.0 - twAmp * 0.45)
            + twAmp * 0.30 * sin(uTime * aSpeed + aPhase)
            + twAmp * 0.15 * sin(uTime * aSpeed * 2.13 + aPhase * 1.71);
          float md = dot(dir, uMoon);
          float moonMask = 1.0 - smoothstep(0.9990, 0.99958, md);
          float moonWash = 1.0 - 0.30 * pow(max(md, 0.0), 18.0);
          float vis = smoothstep(0.14, 0.72, uNight);

          vColor = aColor;
          vAlpha = aBright * twinkle * hor * moonMask * moonWash * vis;
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          gl_Position = projectionMatrix * mv;
          gl_PointSize = aSize * uPx;
        }
      `,
      fragmentShader: /* glsl */ `
        varying vec3 vColor;
        varying float vAlpha;
        void main() {
          if (vAlpha <= 0.01) discard;
          vec2 c = gl_PointCoord - 0.5;
          float r = length(c) * 2.0;
          if (r > 1.0) discard;
          // Tight high-contrast astronomical pinpoint with zero wide fuzzy halo
          float core = exp(-r * r * 9.5);
          float pinpoint = smoothstep(0.68, 0.0, r) * core;
          gl_FragColor = vec4(vColor * pinpoint * vAlpha, 1.0);
        }
      `,
    })
    return { geo: g, mat: m }
  }, [])

  useEffect(() => {
    const onResize = () => { mat.uniforms.uPx.value = Math.min(window.devicePixelRatio || 1, 2) }
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('resize', onResize)
      geo.dispose()
      mat.dispose()
    }
  }, [geo, mat])

  useFrame(({ camera }) => {
    if (ptsRef.current) ptsRef.current.position.copy(camera.position)
  })

  return <points ref={ptsRef} geometry={geo} material={mat} frustumCulled={false} renderOrder={-9} />
}

interface MeteorState {
  timer: number
  period: number
  dur: number
  start: THREE.Vector3
  tangent: THREE.Vector3
  arcLen: number
  mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>
}

function ShootingStars() {
  const groupRef = useRef<THREE.Group>(null)

  const { sharedGeo, meteors } = useMemo(() => {
    const g = new THREE.PlaneGeometry(1, 1, 8, 1)
    const R = rng(4219)
    const periods = [13.5, 19.5, 27.0]
    const initialWaits = [4.0, 11.5, 20.5]

    const list: MeteorState[] = periods.map((period, idx) => {
      const m = new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        depthTest: true,
        blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide,
        fog: false,
        toneMapped: false,
        uniforms: { uAlpha: { value: 0 } },
        vertexShader: /* glsl */ `
          varying vec2 vUv;
          void main() {
            vUv = uv;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          }
        `,
        fragmentShader: /* glsl */ `
          uniform float uAlpha;
          varying vec2 vUv;
          void main() {
            if (uAlpha <= 0.005) discard;
            // vUv.x: 0 = tail end, 1 = bright leading head
            float along = smoothstep(0.0, 0.96, vUv.x);
            float trail = pow(along, 3.0) * (1.0 - smoothstep(0.96, 1.0, vUv.x));
            float y = abs(vUv.y - 0.5) * 2.0;
            float crossCore = exp(-y * y * 18.0);
            float headPin = exp(-pow((vUv.x - 0.955) * 32.0, 2.0)) * exp(-y * y * 10.0) * 1.4;
            float intensity = (trail * crossCore + headPin) * uAlpha;
            vec3 col = mix(vec3(1.8, 2.2, 3.0), vec3(3.4, 3.6, 4.0), along);
            gl_FragColor = vec4(col * intensity, 1.0);
          }
        `,
      })
      const mesh = new THREE.Mesh(g, m)
      mesh.visible = false
      mesh.frustumCulled = false
      mesh.renderOrder = -8
      return {
        timer: initialWaits[idx] + R() * 2.5,
        period,
        dur: 0.72 + R() * 0.34,
        start: new THREE.Vector3(),
        tangent: new THREE.Vector3(1, -0.35, 0).normalize(),
        arcLen: 0.32 + R() * 0.14,
        mesh,
      }
    })
    return { sharedGeo: g, meteors: list }
  }, [])

  useEffect(() => {
    return () => {
      sharedGeo.dispose()
      meteors.forEach((m) => m.mesh.material.dispose())
    }
  }, [sharedGeo, meteors])

  const scratch = useMemo(() => ({
    R: rng(9907),
    pos: new THREE.Vector3(),
    axisX: new THREE.Vector3(),
    axisY: new THREE.Vector3(),
    axisZ: new THREE.Vector3(),
    basis: new THREE.Matrix4(),
  }), [])

  useFrame(({ camera }, dtRaw) => {
    const dt = Math.min(dtRaw, 0.05)
    if (groupRef.current) groupRef.current.position.copy(camera.position)

    const nightVis = THREE.MathUtils.smoothstep(tod.uNight.value, 0.55, 0.95)
    const skyRad = 880

    for (const m of meteors) {
      if (nightVis <= 0.005) {
        m.mesh.visible = false
        continue
      }
      m.timer -= dt
      if (m.timer <= -m.dur) {
        // Queue next rare appearance and randomize a high upper-sky streak path
        m.timer = m.period * (0.85 + scratch.R() * 0.55)
        m.dur = 0.72 + scratch.R() * 0.34
        m.arcLen = 0.30 + scratch.R() * 0.16
        const az = scratch.R() * Math.PI * 2
        const el = 0.42 + scratch.R() * 0.75
        m.start.set(
          Math.cos(az) * Math.cos(el),
          Math.sin(el),
          Math.sin(az) * Math.cos(el)
        ).normalize()
        scratch.axisY.set(0, 1, 0)
        m.tangent.crossVectors(scratch.axisY, m.start).normalize()
        if (scratch.R() < 0.5) m.tangent.negate()
        // Angle gently downward as it burns through the upper atmosphere
        m.tangent.addScaledVector(scratch.axisY, -0.32 - scratch.R() * 0.25).normalize()
        // Ensure orthogonality to start normal
        m.tangent.addScaledVector(m.start, -m.tangent.dot(m.start)).normalize()
        m.mesh.visible = false
        continue
      }

      if (m.timer > 0) {
        m.mesh.visible = false
        continue
      }

      const u = Math.min(1, Math.max(0, -m.timer / m.dur))
      // Crisp entry, graceful sustained streak, smooth fade-out
      const env = Math.sin(Math.PI * Math.pow(u, 0.78))
      const alpha = env * nightVis * 0.95
      const travel = u * m.arcLen
      scratch.pos.copy(m.start).addScaledVector(m.tangent, travel).normalize()

      // Orient ribbon so +X points along flight path and normal faces inward toward viewer
      scratch.axisZ.copy(scratch.pos).negate()
      scratch.axisX.copy(m.tangent).addScaledVector(scratch.pos, -m.tangent.dot(scratch.pos)).normalize()
      scratch.axisY.crossVectors(scratch.axisZ, scratch.axisX).normalize()
      scratch.basis.makeBasis(scratch.axisX, scratch.axisY, scratch.axisZ)

      m.mesh.visible = true
      m.mesh.position.copy(scratch.pos).multiplyScalar(skyRad)
      m.mesh.quaternion.setFromRotationMatrix(scratch.basis)
      const streakLen = 145 + env * 75
      m.mesh.scale.set(streakLen, 2.0, 1)
      m.mesh.material.uniforms.uAlpha.value = alpha
    }
  })

  return (
    <group ref={groupRef}>
      {meteors.map((m, i) => <primitive key={i} object={m.mesh} />)}
    </group>
  )
}

export function Sky() {
  const mat = useMemo(
    () =>
      new THREE.ShaderMaterial({
        side: THREE.BackSide, depthWrite: false, fog: false,
        uniforms: {
          uSun: { value: SUN },
          uMoon: { value: MOON },
          uDusk: tod.uDusk,
          uNight: tod.uNight,
          uTint: { value: NIGHT_TINT },
          uGalAxis: { value: GALACTIC_AXIS },
          uGalU: { value: GALACTIC_U },
          uGalV: { value: GALACTIC_V },
        },
        vertexShader: `varying vec3 vD; void main(){ vD = normalize(position); vec4 p = projectionMatrix * modelViewMatrix * vec4(position, 1.0); gl_Position = p.xyww; }`,
        fragmentShader: /* glsl */ `
          uniform vec3 uSun, uMoon, uTint, uGalAxis, uGalU, uGalV;
          uniform float uDusk, uNight;
          varying vec3 vD;

          float hash3(vec3 p){
            p = fract(p * vec3(443.897, 441.423, 437.195));
            p += dot(p, p.yzx + 19.19);
            return fract((p.x + p.y) * p.z);
          }

          float vnoise3(vec3 p){
            vec3 i = floor(p);
            vec3 f = fract(p);
            f = f * f * (3.0 - 2.0 * f);
            float n000 = hash3(i);
            float n100 = hash3(i + vec3(1,0,0));
            float n010 = hash3(i + vec3(0,1,0));
            float n110 = hash3(i + vec3(1,1,0));
            float n001 = hash3(i + vec3(0,0,1));
            float n101 = hash3(i + vec3(1,0,1));
            float n011 = hash3(i + vec3(0,1,1));
            float n111 = hash3(i + vec3(1,1,1));
            float nx00 = mix(n000, n100, f.x);
            float nx10 = mix(n010, n110, f.x);
            float nx01 = mix(n001, n101, f.x);
            float nx11 = mix(n011, n111, f.x);
            return mix(mix(nx00, nx10, f.y), mix(nx01, nx11, f.y), f.z);
          }

          float fbm(vec3 p){
            float v = 0.0;
            float a = 0.5;
            for (int i = 0; i < 5; i++) {
              v += a * vnoise3(p);
              p = p * 2.09 + vec3(13.1, -7.7, 5.3);
              a *= 0.5;
            }
            return v;
          }

          float ridged(vec3 p){
            float v = 0.0;
            float a = 0.5;
            for (int i = 0; i < 4; i++) {
              float n = 1.0 - abs(vnoise3(p) * 2.0 - 1.0);
              v += a * n * n;
              p = p * 2.13 + vec3(-9.3, 6.1, 11.7);
              a *= 0.5;
            }
            return v;
          }

          void main(){
            float h = max(vD.y, -0.05);
            float sd = max(dot(vD, uSun), 0.0);
            vec3 zen = vec3(0.45, 0.58, 0.8), mid = vec3(0.98, 0.8, 0.62), hor = mix(vec3(1.0, 0.8, 0.56), vec3(1.0, 0.68, 0.38), pow(sd, 3.0));
            vec3 c = mix(hor, mid, smoothstep(0.0, 0.12, h));
            c = mix(c, zen, pow(smoothstep(0.08, 0.75, h), 0.9));
            c += vec3(1.0, 0.72, 0.4) * pow(sd, 6.0) * 0.26 + vec3(1.0, 0.85, 0.6) * pow(sd, 60.0) * 0.6 + vec3(1.0, 0.95, 0.8) * pow(sd, 1800.0) * 3.0 * (1.0 - uNight);
            vec3 dh = mix(vec3(1.0, 0.5, 0.26), vec3(1.0, 0.36, 0.2), pow(sd, 2.0)), dm = vec3(0.92, 0.46, 0.5), dz = vec3(0.3, 0.27, 0.55);
            vec3 cd = mix(dh, dm, smoothstep(0.0, 0.14, h));
            cd = mix(cd, dz, pow(smoothstep(0.1, 0.7, h), 0.8));
            cd += vec3(1.0, 0.55, 0.25) * pow(sd, 5.0) * 0.4;
            c = mix(c, cd, uDusk);
            vec3 lin = pow(c, vec3(2.2));

            // Deep obsidian / midnight navy zenith blending cleanly into dark horizon haze
            vec3 nz = vec3(0.0018, 0.0032, 0.011), nh = vec3(0.012, 0.020, 0.048);
            vec3 nl = mix(nh, nz, pow(smoothstep(0.0, 0.52, h), 0.62)) / uTint;

            vec3 Vn = normalize(vD);
            float md = dot(Vn, uMoon);

            // Photorealistic procedural Milky Way band with domain-warped star clouds & dark Great Rift dust lanes
            float gLat = dot(Vn, uGalAxis);
            vec3 gCoord = vec3(dot(Vn, uGalU), gLat * 3.2, dot(Vn, uGalV));
            // Subtle galactic core bulge direction along the band
            vec3 gCoreDir = normalize(uGalU * cos(-0.55) + uGalV * sin(-0.55));
            float bulge = pow(max(dot(Vn, gCoreDir), 0.0), 3.0);

            // Organic warping along the galactic plane
            vec3 warp = vec3(
              fbm(gCoord * 2.4 + vec3(1.3, -0.7, 2.1)),
              fbm(gCoord * 2.4 + vec3(-2.6, 1.9, 0.4)),
              fbm(gCoord * 2.4 + vec3(0.8, 2.3, -1.5))
            ) - 0.5;
            vec3 wg = gCoord + warp * 0.52;

            float latWarp = gLat + warp.y * 0.065;
            float outerVeil = exp(-latWarp * latWarp * 14.0);
            float innerBand = exp(-latWarp * latWarp * 52.0);
            float ridgeCore = exp(-latWarp * latWarp * 140.0);

            float starClouds = fbm(wg * 3.8 + vec3(3.1, 0.0, -2.4));
            float cloudDetail = ridged(wg * 6.5 + vec3(-1.8, 1.4, 4.2));
            // Dark filamentous interstellar dust lanes carving high-contrast rifts through the center
            float dustField = ridged(wg * 5.2 + vec3(8.1, -1.1, 3.3));
            float dustLane = smoothstep(0.32, 0.78, dustField);
            float riftMask = 1.0 - innerBand * dustLane * 0.88;

            float mwFade = smoothstep(0.03, 0.28, h) * smoothstep(0.14, 0.72, uNight) * (1.0 - 0.48 * pow(max(md, 0.0), 8.0));
            float veilAmt = outerVeil * (0.28 + 0.72 * starClouds) * (0.65 + 0.35 * bulge);
            float coreAmt = (innerBand * (0.35 + 0.65 * cloudDetail) + ridgeCore * 0.35) * (0.52 + 0.68 * bulge);

            vec3 outerCol = vec3(0.011, 0.020, 0.052);  // faint cool midnight slate-blue
            vec3 innerCol = vec3(0.030, 0.036, 0.064);  // crisp silver-blue star clouds
            vec3 coreTint = vec3(0.068, 0.054, 0.044);  // subtle warm dusty gold/cream galactic core
            vec3 galaxy = (outerCol * veilAmt + mix(innerCol, coreTint, bulge * 0.72) * coreAmt) * riftMask;

            // Ultra-fine unresolved micro-star powder sparkling densely along the galactic arms
            vec3 cellP = Vn * 340.0;
            float mp = hash3(floor(cellP));
            vec3 mf = fract(cellP) - 0.5;
            float microStar = step(0.955, mp) * smoothstep(0.45, 0.0, length(mf)) * (innerBand * 0.9 + outerVeil * 0.3) * riftMask;
            galaxy += vec3(0.065, 0.072, 0.095) * microStar;

            nl += (galaxy * mwFade) / uTint;

            // Moon disc, subtle maria, and soft atmospheric moonlight halo
            float moon = smoothstep(0.99955, 0.99962, md);
            vec3 mq = Vn - uMoon * md;
            float sea = smoothstep(0.004, 0.012, length(mq * 1.0 - vec3(0.006, 0.004, 0.0))) * 0.25 + smoothstep(0.003, 0.009, length(mq + vec3(0.007, -0.005, 0.003))) * 0.2 + 0.55;
            vec3 moonC = vec3(1.0, 0.97, 0.9) * moon * 3.2 * sea;
            nl += moonC + (vec3(0.6, 0.65, 0.8) * pow(max(md, 0.0), 2500.0) * 0.35 + vec3(0.3, 0.36, 0.55) * pow(max(md, 0.0), 40.0) * 0.12) / uTint;

            lin = mix(lin, nl, uNight);
            gl_FragColor = vec4(lin, 1.0);
          }
        `,
      }),
    []
  )

  useEffect(() => () => { mat.dispose() }, [mat])

  return (
    <>
      <mesh material={mat} scale={900} renderOrder={-10}><sphereGeometry args={[1, 48, 24]} /></mesh>
      <Starfield />
      <ShootingStars />
    </>
  )
}

function cloudTexture() {
  const c = document.createElement('canvas')
  c.width = 512
  c.height = 256
  const g = c.getContext('2d')!, R = rng(3)
  for (let i = 0; i < 26; i++) {
    const x = 90 + R() * 330, y = 120 + (R() - 0.3) * 70, r = 35 + R() * 60
    const grd = g.createRadialGradient(x, y - r * 0.2, 0, x, y, r)
    grd.addColorStop(0, 'rgba(255,255,255,0.95)')
    grd.addColorStop(0.55, 'rgba(250,252,255,0.7)')
    grd.addColorStop(1, 'rgba(235,242,250,0)')
    g.fillStyle = grd
    g.beginPath()
    g.arc(x, y, r, 0, Math.PI * 2)
    g.fill()
  }
  const t = new THREE.CanvasTexture(c)
  t.colorSpace = THREE.SRGBColorSpace
  return t
}
const CLOUD_DUSK = new THREE.Color('#ff9a8a')
export function Clouds() {
  const tex = useMemo(cloudTexture, [])
  const clouds = useMemo(() => {
    const R = rng(12)
    return Array.from({ length: 18 }, () => {
      const a = R() * Math.PI * 2, d = 300 + R() * 250
      return { x: Math.cos(a) * d, y: 110 + R() * 90, z: Math.sin(a) * d - 40, s: 110 + R() * 120, speed: 0.6 + R() * 0.9, o: 0.7 + R() * 0.25 }
    })
  }, [])
  const refs = useMemo<(THREE.Sprite | null)[]>(() => [], [])
  useFrame((_, dt) => {
    clouds.forEach((c, i) => {
      c.x += c.speed * dt
      if (c.x > 560) c.x = -560
      const r = refs[i]
      if (!r) return
      r.position.set(c.x, c.y, c.z)
      r.material.opacity = c.o * (1 - sm(0.08, 0.55, tod.uNight.value))
      r.material.color.set('#ffd2b0').lerp(CLOUD_DUSK, tod.uDusk.value)
    })
  })
  return (
    <>
      {clouds.map((c, i) => (
        <sprite key={i} ref={(r) => { refs[i] = r }} position={[c.x, c.y, c.z]} scale={[c.s, c.s * 0.45, 1]} renderOrder={-5}>
          <spriteMaterial map={tex} color="#ffd2b0" transparent opacity={c.o} depthWrite={false} fog={false} />
        </sprite>
      ))}
    </>
  )
}
