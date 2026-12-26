import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// Library build: one ES module that defines <agent-chat>, with React bundled in,
// so a host page needs a single script tag whatever framework it uses.
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@embedded-agent-kit/protocol': fileURLToPath(new URL('../protocol/src/index.ts', import.meta.url)),
    },
  },
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  build: {
    lib: {
      entry: fileURLToPath(new URL('./src/index.ts', import.meta.url)),
      formats: ['es'],
      fileName: () => 'agent-chat.js',
    },
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: true,
    minify: true,
  },
});
