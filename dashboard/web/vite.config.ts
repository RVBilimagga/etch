import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vite'

// Backend (FastAPI, docs/CONTRACTS.md §5) runs on :8000. Proxy both REST and WebSockets
// so the app always talks to its own origin.
const BACKEND = process.env.ETCH_API ?? 'http://localhost:8000'

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // three.js lives in the lazily loaded HeroShader chunk (~290 kB gz); the app shell does not wait on it.
  build: { chunkSizeWarningLimit: 1300 },
  server: {
    port: 5173,
    proxy: {
      '/api': { target: BACKEND, changeOrigin: true },
      '/ws': { target: BACKEND.replace(/^http/, 'ws'), ws: true, changeOrigin: true },
    },
  },
})
