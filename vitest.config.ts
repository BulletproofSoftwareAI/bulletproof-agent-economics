import { randomBytes } from 'node:crypto';
import { defineConfig } from 'vitest/config';

// Auth fails closed without a JWT secret, so the suite runs with a random
// per-run secret (never a literal in source). Tests that need the
// no-secret path re-import config with their own environment.
const testJwtSecret = randomBytes(32).toString('hex');

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/__tests__/**/*.test.ts', 'tests/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      include: ['src/**/*.ts'],
      exclude: [
        'src/**/__tests__/**',
        'src/dashboard/**',
        'src/run-migrations.ts',
      ],
      thresholds: {
        lines: 80,
        functions: 80,
        branches: 75,
        statements: 80,
      },
    },
    testTimeout: 30000,
    env: {
      ECONOMICS_JWT_SECRET: testJwtSecret,
    },
  },
});
