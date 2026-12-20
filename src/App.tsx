import { Suspense, useEffect, useState } from 'react'
import { Canvas } from '@react-three/fiber'
import * as THREE from 'three'
import World from './World'
import Overlay from './ui/Overlay'
import { getSceneHeight } from './night/tod'
import { CodeEditor } from './night/CodeEditor'
import { ReelOverlay } from './night/Reel'
import { useValley } from './store'

const quality = new URLSearchParams(window.location.search).get('q') || 'high'

const isSoftwareGl = (() => {
  try {
    const gl = document.createElement('canvas').getContext('webgl2')
    if (!gl) return true
    const ext = gl.getExtension('WEBGL_debug_renderer_info')
    const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER
    const gpu = String(gl.getParameter(param))
    gl.getExtension('WEBGL_lose_context')?.loseContext()
    return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu)
  } catch {
    return false
  }
})()

export default function App() {
  const mode = useValley((s) => s.mode)
  const isReel = mode === 'reel' || mode === 'code'
  const isCode = mode === 'code'
  const [sceneH, setSceneH] = useState(() => getSceneHeight(isCode))

  useEffect(() => {
    const onResize = () => setSceneH(getSceneHeight(isCode))
    onResize()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [isCode])

  return (
    <>
      <div style={isCode ? { position: 'fixed', left: 0, top: 0, width: '100%', height: sceneH } : { position: 'fixed', inset: 0 }}>
        <Canvas
          key={isReel ? 'reel' : 'garden'}
          frameloop={isReel ? 'never' : 'always'}
          shadows={!isSoftwareGl}
          dpr={isSoftwareGl ? 1 : [1, quality === 'low' ? 1.25 : 1.75]}
          gl={{ preserveDrawingBuffer: isReel, antialias: false, powerPreference: 'high-performance', toneMapping: THREE.ACESFilmicToneMapping, toneMappingExposure: 1.05 }}
          camera={{ fov: isCode ? 48 : 55, near: 0.05, far: 2000, position: [26, 46, 118] }}
        >
          <Suspense fallback={null}>
            <World quality={quality} isReel={isReel} isCode={isCode} isSoftwareGl={isSoftwareGl} />
          </Suspense>
        </Canvas>
      </div>
      {isCode && <><style>{'html,body,#root{background:#000 !important}'}</style><CodeEditor sceneH={sceneH} /></>}
      {isReel ? <ReelOverlay isCode={isCode} sceneH={sceneH} /> : <Overlay />}
    </>
  )
}
