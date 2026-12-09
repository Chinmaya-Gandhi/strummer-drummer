/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
  base: '/strummer-drummer/',
  build: {
    target: 'es2022',
    assetsInlineLimit: 0,
  },
  worker: {
    format: 'es',
  },
  plugins: [
    VitePWA({
      registerType: 'prompt',
      includeAssets: ['favicon.svg', 'icons/apple-touch-icon.png', 'worklets/tap-processor.js', 'samples/*.wav'],
      manifest: {
        name: 'Strummer Drummer',
        short_name: 'Strummer Drummer',
        description: 'Play, sing or hum and a drummer joins in: drum kit, bongos, cajón and percussion, in real time.',
        theme_color: '#0d0a12',
        background_color: '#0d0a12',
        display: 'standalone',
        orientation: 'portrait',
        start_url: '/strummer-drummer/',
        scope: '/strummer-drummer/',
        categories: ['music', 'entertainment'],
        icons: [
          { src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,svg,png,wav,webmanifest}'],
        maximumFileSizeToCacheInBytes: 4 * 1024 * 1024,
        navigateFallback: 'index.html',
        // Take over the first visit as soon as the cache is ready, so the app reads samples from it.
        clientsClaim: true,
      },
    }),
  ],
  test: {
    include: ['tests/**/*.test.ts'],
    testTimeout: 120000,
  },
});
