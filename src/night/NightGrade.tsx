import { forwardRef, useMemo } from 'react'
import { Effect } from 'postprocessing'
import * as THREE from 'three'
import { tod, NIGHT_TINT } from './tod'

const frag = /* glsl */ `
  uniform float uDusk, uNight; uniform vec3 uTint;
  void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor){
    vec3 c = inputColor.rgb;
    c = mix(c, c * vec3(1.02, 0.74, 0.66) * 0.82, uDusk);
    float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
    vec3 moon = mix(c, vec3(l), 0.45) * uTint + max(c - 1.0, 0.0) * 0.55;
    outputColor = vec4(mix(c, moon, uNight), inputColor.a);
  }`

class NightGradeEffect extends Effect {
  constructor() {
    super('NightGrade', frag, {
      uniforms: new Map<string, THREE.Uniform>([
        ['uDusk', tod.uDusk],
        ['uNight', tod.uNight],
        ['uTint', new THREE.Uniform(NIGHT_TINT)],
      ]),
    })
  }

  override update() {
    this.uniforms.get('uDusk')!.value = tod.uDusk.value
    this.uniforms.get('uNight')!.value = tod.uNight.value
  }
}

export const NightGrade = forwardRef(function NightGrade(_props: Record<string, never>, ref: React.ForwardedRef<NightGradeEffect>) {
  const effect = useMemo(() => new NightGradeEffect(), [])
  return <primitive ref={ref} object={effect} dispose={null} />
})
