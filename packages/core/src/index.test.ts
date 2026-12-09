import { describe, expect, it } from 'vitest';
import { CORE_VERSION, coreBanner } from './index.js';

describe('@setuptrail/core smoke test', () => {
  it('exposes a version', () => {
    expect(CORE_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('renders the core banner', () => {
    expect(coreBanner()).toContain('SetupTrail core');
  });
});