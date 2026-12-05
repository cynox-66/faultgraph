import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Landing: normal build with split chunks (hero first, graph demo lazy).
export default defineConfig({
  root: 'landing',
  plugins: [react()],
  build: {
    outDir: '../dist/landing',
    emptyOutDir: true,
    assetsDir: 'l',
    assetsInlineLimit: 0,
    target: 'es2022',
  },
});
