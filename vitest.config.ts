import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.{test,spec}.?(c|m)[jt]s?(x)'],
    environment: 'node',
    clearMocks: true,
    mockReset: true,
    restoreMocks: true,
  },
});
