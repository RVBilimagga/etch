import { ShaderGradient, ShaderGradientCanvas } from '@shadergradient/react'
import type { Theme } from '../theme'

// Own chunk: three.js + R3F load only after first paint (see Hero.tsx). Colours are the live-blue and
// benign-green tokens: pushed toward black in dark mode, washed toward white in light mode. Grain is off and
// the waves are long and slow, so the field reads as light behind the product card, not as noise.
// lazyLoad unmounts the WebGL canvas while the hero is off-screen.
const PALETTE: Record<Theme, { c1: string; c2: string; c3: string; brightness: number }> = {
  dark: { c1: '#1d4fd8', c2: '#02040c', c3: '#0f9e88', brightness: 1.1 },
  light: { c1: '#4aa3ff', c2: '#f6fafd', c3: '#58d3b5', brightness: 1.2 },
}

export default function HeroShader({ still, theme }: { still: boolean; theme: Theme }) {
  const p = PALETTE[theme]
  return (
    <ShaderGradientCanvas
      className="shader-in"
      style={{ position: 'absolute', inset: 0 }}
      pixelDensity={1}
      fov={45}
      lazyLoad
      threshold={0}
      rootMargin="120px"
      powerPreference="low-power"
      pointerEvents="none"
    >
      <ShaderGradient
        control="props"
        type="plane"
        animate={still ? 'off' : 'on'}
        uTime={2}
        uSpeed={0.08}
        uStrength={1.6}
        uDensity={1.1}
        uFrequency={4}
        uAmplitude={1}
        positionX={0}
        positionY={0}
        positionZ={0}
        rotationX={0}
        rotationY={0}
        rotationZ={225}
        color1={p.c1}
        color2={p.c2}
        color3={p.c3}
        reflection={0.1}
        cAzimuthAngle={180}
        cPolarAngle={90}
        cDistance={3.2}
        cameraZoom={1}
        lightType="3d"
        brightness={p.brightness}
        grain="off"
        enableTransition={false}
      />
    </ShaderGradientCanvas>
  )
}
