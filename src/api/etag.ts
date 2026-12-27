/**
 * A strong ETag and the answer it goes with, for the two routes that serve one body to many callers (`/v1/servers`,
 * `/v1/directory`). The body is serialised ONCE and the ETag is the quoted base64url SHA-256 of those exact bytes, so the same
 * data gives the same ETag. Express's own ETag stays on for the rest of the app; setting the header here makes Express answer
 * 304 from it, for a list of tags and for the `W/` form a compressing proxy sends.
 */
import { createHash } from 'node:crypto';
import type { Response } from 'express';

export function strongEtag(body: string): string {
  return `"${createHash('sha256').update(body).digest('base64url')}"`;
}

/** Sends `value` as JSON with its strong ETag; Express turns it into a 304 with no body when the request's validator matches. */
export function sendWithEtag(res: Response, value: unknown): void {
  const body = JSON.stringify(value);
  res.set('ETag', strongEtag(body)).type('application/json').send(body);
}
