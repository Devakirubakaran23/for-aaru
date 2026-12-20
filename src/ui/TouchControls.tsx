import { useEffect, useRef } from 'react'
import { live } from '../store'

interface StickProps {
  side: 'left' | 'right'
  label: string
  ariaLabel: string
  onVector: (x: number, y: number) => void
  onStart?: () => void
}

const DEADZONE = 0.08

/**
 * Minimal translucent obsidian circular joystick with independent pointerId tracking
 * so left (look) and right (walk) controllers operate simultaneously on multi-touch devices.
 * Uses direct DOM transforms to avoid React re-renders during active dragging.
 */
function VirtualStick({ side, label, ariaLabel, onVector, onStart }: StickProps) {
  const padRef = useRef<HTMLDivElement>(null)
  const knobRef = useRef<HTMLDivElement>(null)
  const activeId = useRef<number | null>(null)
  const center = useRef({ x: 0, y: 0, maxR: 38 })

  const onVectorRef = useRef(onVector)
  onVectorRef.current = onVector

  const applyVector = (clientX: number, clientY: number) => {
    const { x: cx, y: cy, maxR } = center.current
    const dx = clientX - cx
    const dy = clientY - cy
    const dist = Math.hypot(dx, dy)
    const clamped = Math.min(dist, maxR)
    const nx = dist > 0.001 ? dx / dist : 0
    const ny = dist > 0.001 ? dy / dist : 0

    const tx = nx * clamped
    const ty = ny * clamped
    if (knobRef.current) {
      knobRef.current.style.transform = `translate3d(${tx}px, ${ty}px, 0)`
    }

    const rawMag = clamped / maxR
    if (rawMag <= DEADZONE) {
      onVectorRef.current(0, 0)
    } else {
      const scaled = (rawMag - DEADZONE) / (1 - DEADZONE)
      // Invert Y so dragging upward yields +1 (forward / look up)
      onVectorRef.current(nx * scaled, -ny * scaled)
    }
  }

  const release = (e?: React.PointerEvent<HTMLDivElement>) => {
    if (e && activeId.current !== null && e.pointerId !== activeId.current) return
    activeId.current = null
    padRef.current?.classList.remove('active')
    if (knobRef.current) {
      knobRef.current.style.transform = 'translate3d(0px, 0px, 0)'
    }
    onVectorRef.current(0, 0)
  }

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return
    if (activeId.current !== null) return
    e.stopPropagation()
    e.preventDefault()

    const el = e.currentTarget
    const rect = el.getBoundingClientRect()
    center.current = {
      x: rect.left + rect.width * 0.5,
      y: rect.top + rect.height * 0.5,
      maxR: rect.width * 0.36,
    }
    activeId.current = e.pointerId
    el.setPointerCapture?.(e.pointerId)
    el.classList.add('active')
    onStart?.()
    applyVector(e.clientX, e.clientY)
  }

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerId !== activeId.current) return
    e.stopPropagation()
    e.preventDefault()
    applyVector(e.clientX, e.clientY)
  }

  useEffect(() => {
    return () => {
      onVectorRef.current(0, 0)
    }
  }, [])

  return (
    <div className={`fp-stick-wrap ${side}`}>
      <div
        ref={padRef}
        className="fp-stick"
        role="application"
        aria-label={ariaLabel}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={release}
        onPointerCancel={release}
        onLostPointerCapture={release}
      >
        {/* Subtle monochrome orientation ticks */}
        <svg className="fp-stick-glyph" viewBox="0 0 100 100" aria-hidden="true">
          {side === 'left' ? (
            <>
              <polyline points="44,18 50,12 56,18" />
              <polyline points="44,82 50,88 56,82" />
              <polyline points="18,44 12,50 18,56" />
              <polyline points="82,44 88,50 82,56" />
              <circle cx="50" cy="50" r="2" fill="currentColor" stroke="none" />
            </>
          ) : (
            <>
              <circle cx="50" cy="50" r="14" strokeDasharray="3 4" />
              <line x1="50" y1="14" x2="50" y2="26" />
              <line x1="50" y1="74" x2="50" y2="86" />
              <line x1="14" y1="50" x2="26" y2="50" />
              <line x1="74" y1="50" x2="86" y2="50" />
            </>
          )}
        </svg>
        <div ref={knobRef} className="fp-knob" />
      </div>
      <span className="fp-label">{label}</span>
    </div>
  )
}

/**
 * Dual simultaneous on-screen first-person controls:
 * - Bottom-left: directional walking joystick relative to facing view
 * - Bottom-right: smooth look / view control (yaw pan + clamped pitch tilt)
 */
export default function TouchControls() {
  const activateFP = () => {
    live.fpActive = true
  }

  return (
    <div className="fp-controls" aria-label="First-person camera controls">
      <VirtualStick
        side="left"
        label="Walk"
        ariaLabel="Walk movement joystick"
        onStart={activateFP}
        onVector={(x, y) => {
          live.move.x = x
          live.move.y = y
        }}
      />
      <VirtualStick
        side="right"
        label="Look"
        ariaLabel="Look around joystick"
        onStart={activateFP}
        onVector={(x, y) => {
          live.look.x = x
          live.look.y = y
        }}
      />
    </div>
  )
}
