import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { viteSingleFile } from 'vite-plugin-singlefile';

export default defineConfig({
  root: 'landing',
  plugins: [react(), viteSingleFile()],
  build: {
    outDir: '../dist/landing',
    emptyOutDir: true,
    assetsInlineLimit: 1024 * 1024,
  },
});
