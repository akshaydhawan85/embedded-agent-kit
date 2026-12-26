import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const src = (path: string) => fileURLToPath(new URL(path, import.meta.url));

// Workspace packages resolve to their TypeScript sources, so tests never need a build.
const alias = {
  '@embedded-agent-kit/protocol': src('./packages/protocol/src/index.ts'),
  '@embedded-agent-kit/server': src('./packages/server/src/index.ts'),
  '@embedded-agent-kit/component': src('./packages/component/src/index.ts'),
};

export default defineConfig({
  resolve: { alias },
  test: {
    projects: [
      {
        resolve: { alias },
        test: { name: 'protocol', include: ['packages/protocol/test/**/*.test.ts'], environment: 'node' },
      },
      {
        resolve: { alias },
        test: {
          name: 'server',
          include: ['packages/server/test/**/*.test.ts'],
          environment: 'node',
          testTimeout: 15_000,
        },
      },
      {
        resolve: { alias },
        test: {
          name: 'component',
          include: ['packages/component/test/**/*.test.{ts,tsx}'],
          environment: 'jsdom',
        },
      },
    ],
  },
});
