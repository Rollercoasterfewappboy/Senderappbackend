import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { isAllowedSocketOrigin } = require('../utils/socketOriginPolicy.js');

describe('Socket.IO origin policy', () => {
  const allowedOrigins = new Set(['http://127.0.0.1:5173']);

  it.each([undefined, null, 'null', 'file://', 'http://127.0.0.1:5173'])(
    'allows Electron and configured frontend origin %s',
    (origin) => {
      expect(isAllowedSocketOrigin(origin, allowedOrigins)).toBe(true);
    },
  );

  it('rejects unconfigured origins', () => {
    expect(isAllowedSocketOrigin('https://untrusted.example', allowedOrigins)).toBe(false);
  });
});
