import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Local: Cloud, the Mail API (address keys) and the Drive API behind the dev server, so the page talks to its own
// origin. Encrypted chunks go straight to S3 with signed URLs, as in production.
const CLOUD = process.env.CLOUD_API_URL ?? 'http://127.0.0.1:8095'
const MAIL = process.env.MAIL_API_URL ?? 'http://127.0.0.1:8097'
const DRIVE = process.env.DRIVE_API_URL ?? 'http://127.0.0.1:8098'

export default defineConfig({
  plugins: [react()],
  worker: { format: 'es' },
  server: {
    port: 5191, strictPort: true,
    proxy: {
      '/cloud': { target: CLOUD, changeOrigin: true, rewrite: (p) => p.replace(/^\/cloud/, '') },
      '/mail-api': { target: MAIL, changeOrigin: true, rewrite: (p) => p.replace(/^\/mail-api/, '') },
      '/drive-api': { target: DRIVE, changeOrigin: true, rewrite: (p) => p.replace(/^\/drive-api/, '') },
    },
  },
})
