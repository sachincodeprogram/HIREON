import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Local dev me /api ko live backend par proxy karo — Vercel par vercel.json yahi karta hai.
// Same-origin rehne se backend ke CORS (ALLOWED_ORIGINS) me kuch badalna nahi padta.
const BACKEND = process.env.HIREON_API_ORIGIN || 'https://hireon-2b4t.onrender.com'

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api': {
        target: BACKEND,
        changeOrigin: true,
        // Browser POST/PUT/PATCH par "Origin: http://localhost:5173" bhejta hai — backend ke
        // ALLOWED_ORIGINS me localhost nahi, to save/preview CORS se fail hote the (GET chal jaate).
        // Proxy server-to-server hai, isliye Origin hata do; live (Vercel) par koi asar nahi.
        configure: (proxy) => {
          proxy.on('proxyReq', (proxyReq) => { proxyReq.removeHeader('origin') })
        },
      },
    },
  },
})
