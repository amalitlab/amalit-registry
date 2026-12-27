import { describe, expect, it } from 'vitest';
import { TYP } from './index.js';

describe('@amalit/registry-client', () => {
  it('the five typ strings are pinned', () => {
    expect(TYP).toEqual({
      receipt: 'amalit-receipt+jwt',
      change: 'amalit-change+jwt',
      request: 'amalit-request+jwt',
      hop: 'amalit-hop+jwt',
      link: 'amalit-link+jwt',
    });
  });
});
