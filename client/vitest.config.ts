import { defineConfig } from 'vitest/config';

// Unit tests for framework-free logic (the game tree, clocks, ratings). Components are
// not tested here — these specs import no Angular, so plain vitest runs them.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.spec.ts'],
  },
});
