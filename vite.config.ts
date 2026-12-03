import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

const rootDir = import.meta.dirname;

export default defineConfig({
  root: resolve(rootDir, 'src/m3'),
  plugins: [viteSingleFile()],
  build: {
    outDir: resolve(rootDir, 'dist/web'),
    emptyOutDir: true,
    assetsInlineLimit: 100_000_000,
    cssCodeSplit: false,
    target: 'es2022',
  },
});
