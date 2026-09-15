import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react()],
  base: '/performancePulse/', // Add this line!
  server: {
    // The app calls /wp-json relatively so that it is always same-origin in
    // production. In dev there is no WordPress on localhost, so proxy those
    // calls to the live site instead.
    proxy: {
      '/wp-json': {
        target: 'https://www.rohrmanacademy.com',
        changeOrigin: true,
        secure: true,
      },
    },
  },
})