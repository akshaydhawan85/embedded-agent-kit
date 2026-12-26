import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const agentServer = process.env.AGENT_SERVER_URL ?? 'http://127.0.0.1:4100';
const src = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@embedded-agent-kit/component': src('../../packages/component/src/index.ts'),
      '@embedded-agent-kit/protocol': src('../../packages/protocol/src/index.ts'),
    },
  },
  define: { 'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'development') },
  server: {
    port: Number(process.env.DEMO_PORT ?? 5180),
    strictPort: true,
    proxy: {
      // The page talks to /agent; Vite forwards it to the agent server.
      '/agent': {
        target: agentServer,
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/agent/, ''),
      },
    },
  },
  preview: { port: Number(process.env.DEMO_PORT ?? 5180), strictPort: true },
});
