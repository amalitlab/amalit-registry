import { describe, expect, it } from 'vitest';
import { createDamagedRowLog } from './damagedRowLog.js';

const DAY = 24 * 60 * 60 * 1000;

function make(cap: number) {
  const lines: string[] = [];
  let now = 1_000_000;
  const noteAt = createDamagedRowLog({ cap, intervalMs: DAY, emit: (line) => void lines.push(line) });
  const note = (kid: string) => noteAt(kid, now);
  return { note, lines, advance: (ms: number) => void (now += ms) };
}

describe('the damaged-row log (#51 items 2 and 4)', () => {
  it('logs a kid once, then at most once a day', () => {
    const { note, lines, advance } = make(10);
    note('a');
    note('a');
    advance(DAY - 1);
    note('a');
    expect(lines).toEqual(['jwks.row_unreadable']);
    advance(1);
    note('a');
    expect(lines).toEqual(['jwks.row_unreadable', 'jwks.row_unreadable']);
    note('a');
    expect(lines).toHaveLength(2);
  });

  it('each kid has its own day', () => {
    const { note, lines, advance } = make(10);
    note('a');
    advance(DAY / 2);
    note('b');
    expect(lines).toHaveLength(2);
    advance(DAY / 2);
    note('a');
    note('b');
    expect(lines).toHaveLength(3);
  });

  it('at the cap a new kid is silent, and one last line says the cap is reached: no count, no kid, once', () => {
    const { note, lines } = make(2);
    note('kid-one');
    note('kid-two');
    expect(lines).toEqual(['jwks.row_unreadable', 'jwks.row_unreadable']);
    note('kid-three');
    note('kid-four');
    note('kid-three');
    expect(lines).toEqual(['jwks.row_unreadable', 'jwks.row_unreadable', 'jwks.row_unreadable.cap_reached']);
    for (const line of lines) expect(line).not.toMatch(/kid|\d/);
  });

  it('a kid already held is still logged again after its day when the cap is reached', () => {
    const { note, lines, advance } = make(1);
    note('a');
    note('b');
    advance(DAY);
    note('a');
    expect(lines).toEqual(['jwks.row_unreadable', 'jwks.row_unreadable.cap_reached', 'jwks.row_unreadable']);
  });
});
