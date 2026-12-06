import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
  root: fileURLToPath(new URL('./WebContent', import.meta.url)),
  base: './',
  build: {
    outDir: fileURLToPath(new URL('./dist', import.meta.url)),
    emptyOutDir: true,
    rollupOptions: {
      input: {
        index: fileURLToPath(new URL('./WebContent/index.html', import.meta.url)),
        jinghu: fileURLToPath(new URL('./WebContent/JingHuHighTrain.html', import.meta.url)),
        national: fileURLToPath(new URL('./WebContent/NationalRail.html', import.meta.url)),
      },
    },
  },
});
