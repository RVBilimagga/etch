import { useSyncExternalStore } from 'react'

// Theme preference (system | light | dark), persisted in localStorage. index.html applies it before first
// paint; this store keeps <html class> in sync afterwards and follows the OS while the preference is "system".

export type ThemePref = 'system' | 'light' | 'dark'
export type Theme = 'light' | 'dark'

const KEY = 'etch-theme'
const mq = matchMedia('(prefers-color-scheme: dark)')
const subs = new Set<() => void>()

function readPref(): ThemePref {
  try {
    const v = localStorage.getItem(KEY)
    return v === 'light' || v === 'dark' ? v : 'system'
  } catch {
    return 'system'
  }
}

let pref = readPref()
let resolved: Theme = resolve(pref)
let snap = { pref, theme: resolved }

function resolve(p: ThemePref): Theme {
  return p === 'system' ? (mq.matches ? 'dark' : 'light') : p
}

function apply() {
  resolved = resolve(pref)
  const r = document.documentElement
  // drop transitions for one frame so every surface swaps at once (no half-faded borders)
  r.classList.add('theme-switching')
  r.classList.toggle('dark', resolved === 'dark')
  r.classList.toggle('light', resolved === 'light')
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', resolved === 'dark' ? '#000000' : '#ffffff')
  requestAnimationFrame(() => requestAnimationFrame(() => r.classList.remove('theme-switching')))
  snap = { pref, theme: resolved }
  subs.forEach((f) => f())
}

mq.addEventListener('change', () => { if (pref === 'system') apply() })
window.addEventListener('storage', (e) => { if (e.key === KEY) { pref = readPref(); apply() } })

export function setThemePref(p: ThemePref) {
  pref = p
  try {
    if (p === 'system') localStorage.removeItem(KEY)
    else localStorage.setItem(KEY, p)
  } catch { /* private mode: in-memory only */ }
  apply()
}

const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f) } }

/** Current preference and the theme it resolves to. */
export function useTheme() {
  return useSyncExternalStore(subscribe, () => snap)
}
