import { useFrame, useThree } from '@react-three/fiber'
import { EffectComposer, Bloom, Vignette, DepthOfField } from '@react-three/postprocessing'
import { useEffect, useMemo, useRef } from 'react'
import { Terrain, Grass, LeafSprites, SpriteScale, Sky, Clouds, SUN, FOG } from './world/Landscape'
import { Pollen, DriftingPetals, LightRays } from './world/Atmosphere'
import SakuraTree from './world/SakuraTree'
import PhotoFlowers from './garden/PhotoFlowers'
import Butterflies from './creatures/Butterflies'
import Rabbits from './creatures/Rabbits'
import CameraDirector from './camera/CameraDirector'
import { windUniforms } from './shaders/wind'
import { live } from './store'
import { reel, tod, MOON, sm } from './night/tod'
import { NightGrade } from './night/NightGrade'
import Fireflies from './night/Fireflies'
import NightFlowers from './night/NightFlowers'
import FireflyHearts from './night/FireflyHearts'
import DayNightFlowers from './night/DayNightFlowers'
import RealGrass from './night/RealGrass'
import { ReelDriver, ReelCamera, applyTime, camPose, DUR, updateOverlay } from './night/Reel'
import * as THREE from 'three'

const QUALITY: Record<string, { flowers: number; grass: number; sprites: number; leaves: number; butterflies: number; shadows: number; dof: boolean }> = {
  low: { flowers: 0.45, grass: 60000, sprites: 160000, leaves: 90000, butterflies: 14, shadows: 1024, dof: false },
  medium: { flowers: 0.7, grass: 100000, sprites: 260000, leaves: 160000, butterflies: 18, shadows: 2048, dof: false },
  high: { flowers: 1, grass: 140000, sprites: 380000, leaves: 240000, butterflies: 24, shadows: 2048, dof: true },
}

function Clock({ isReel }: { isReel: boolean }) {
  useFrame((_, dt) => {
    live.time = isReel ? 40 + reel.t : live.time + Math.min(dt, 0.05)
    windUniforms.uTime.value = live.time
    if (isReel) updateOverlay(reel.t)
  }, -10)
  return null
}

const GARDEN_CYCLE_DUR = 120

/**
 * Runs the exact same Day-to-Night Reel environment cycle continuously in free-roam
 * Explore Garden mode (120 s seamless loop: golden hour -> sunset -> night -> dawn -> day)
 * without touching or hijacking the free-roam camera controller.
 */
function GardenCycle() {
  const { scene } = useThree()
  const uRef = useRef(0)
  const tRef = useRef(0)
  const moonDir = useMemo(() => {
    const fw = camPose(DUR, new THREE.Vector3(), new THREE.Vector3())
    const yaw = 0.2
    return {
      fx: fw.x * Math.cos(yaw) - fw.z * Math.sin(yaw),
      fz: fw.x * Math.sin(yaw) + fw.z * Math.cos(yaw),
    }
  }, [])

  useEffect(() => {
    uRef.current = 0
    tRef.current = 0
    const el0 = 0.05
    MOON.set(moonDir.fx * Math.cos(el0), Math.sin(el0), moonDir.fz * Math.cos(el0)).normalize()
    reel.t = 0
    applyTime(0, scene)
  }, [scene, moonDir])

  useFrame((_, dt) => {
    // Keep sunset/golden hour (1x) and deep night (2x) unchanged;
    // run dawn/sunrise ~50% longer (~4.1s) and midday/afternoon 2x faster (half duration)
    const tPrev = tRef.current
    const speed = uRef.current < 0.5
      ? 1 + 3 * (1 - sm(4.5, 6.0, tPrev)) + sm(10.5, 13.5, tPrev)
      : 4 - 2 * sm(11.2, 13.5, tPrev) + (1 - sm(11.2, 13.5, tPrev)) * 0.62 * sm(4.0, 6.0, tPrev)
    uRef.current = (uRef.current + (Math.min(dt, 0.1) * speed) / GARDEN_CYCLE_DUR) % 1
    const u = uRef.current
    // Smooth periodic ping-pong over the Reel timeline (zero jump & zero slope at noon/midnight)
    const tri = u < 0.5 ? u * 2 : (1 - u) * 2
    const t = tri * tri * (3 - 2 * tri) * DUR
    tRef.current = t
    const el = 0.05 + 0.44 * sm(10, 17, t)
    MOON.set(moonDir.fx * Math.cos(el), Math.sin(el), moonDir.fz * Math.cos(el)).normalize()
    reel.t = t
    applyTime(t, scene)
  })

  return null
}

const SUNSET_C = new THREE.Color('#ff7a4a'), MOON_C = new THREE.Color('#bcd0ff')

function Sun({ mapSize }: { mapSize: number }) {
  const light = useRef<THREE.DirectionalLight>(null)
  useFrame(({ camera }) => {
    const l = light.current
    if (!l) return
    l.target.position.set(camera.position.x, camera.position.y - 1, camera.position.z - 6)
    l.position.copy(l.target.position).addScaledVector(SUN, 40)
    l.target.updateMatrixWorld()
    const n = tod.uNight.value, d = tod.uDusk.value
    l.intensity = 2.3 * (1 - 0.35 * d) * (1 - 0.25 * n)
    l.color.set('#ffb877').lerp(SUNSET_C, d).lerp(MOON_C, n)
  })
  return (
    <directionalLight
      ref={light} intensity={2.3} color="#ffb877" castShadow
      shadow-mapSize={[mapSize, mapSize]} shadow-bias={-0.0004} shadow-normalBias={0.02}
      shadow-camera-left={-14} shadow-camera-right={14} shadow-camera-top={14} shadow-camera-bottom={-14} shadow-camera-near={1} shadow-camera-far={90}
    />
  )
}

function NightSharpDoF() {
  const dofRef = useRef<{ bokehScale: number } | null>(null)
  useFrame(() => {
    if (!dofRef.current) return
    dofRef.current.bokehScale = 2.2 * (1 - sm(0.08, 0.5, tod.uNight.value))
  })
  return <DepthOfField ref={dofRef as never} worldFocusDistance={4.5} worldFocusRange={9} bokehScale={2.2} />
}

const FX = new URLSearchParams(window.location.search).get('fx') !== '0'
const NO_GRASS = new URLSearchParams(window.location.search).has('nog')
const NO_BUTTERFLIES = new URLSearchParams(window.location.search).has('nob')

export default function World({ quality = 'high', isReel = false, isCode = false, isSoftwareGl = false }: { quality?: string; isReel?: boolean; isCode?: boolean; isSoftwareGl?: boolean }) {
  const q = QUALITY[quality] || QUALITY.high
  return (
    <>
      <Clock isReel={isReel} />
      {!isReel && <GardenCycle />}
      <SpriteScale />
      <fog attach="fog" args={[FOG.color, FOG.near, FOG.far]} />
      <hemisphereLight args={['#ffd9b4', '#4f6a2a', 1.05]} />
      <Sun mapSize={isSoftwareGl ? 1024 : q.shadows} />
      <Sky />
      <Clouds />
      <Terrain />
      <SakuraTree quality={quality} />
      <Grass count={isReel ? Math.round(q.grass * 0.5) : q.grass} />
      {isReel && !NO_GRASS && <RealGrass />}
      <LeafSprites count={q.leaves} />
      <PhotoFlowers quality={quality} />
      {!isReel && <Rabbits />}
      {!NO_BUTTERFLIES && <Butterflies count={q.butterflies} />}
      <Pollen />
      <DriftingPetals />
      <LightRays />
      {isReel ? <><ReelDriver isCode={isCode} /><ReelCamera /></> : <CameraDirector />}
      {isReel && <DayNightFlowers />}
      <NightFlowers />
      <Fireflies />
      {isReel && <FireflyHearts isCode={isCode} />}
      {FX && (
        <EffectComposer multisampling={isSoftwareGl ? 0 : 4}>
          {q.dof && !isSoftwareGl && <NightSharpDoF />}
          <NightGrade />
          <Bloom mipmapBlur luminanceThreshold={0.82} luminanceSmoothing={0.25} intensity={0.45} radius={0.65} />
          <Vignette eskil={false} offset={0.35} darkness={0.42} />
        </EffectComposer>
      )}
    </>
  )
}
