/**
 * Test helpers for signed requests (R4): a server with a real Ed25519 key, the two sample signed routes the acceptance
 * tests mount (`POST /v1/test/echo`, `POST /v1/names/test-echo`, each 204), and one signed call.
 */
import { createPrivateKey, type KeyObject } from 'node:crypto';
import type { Express } from 'express';
import { generateServerKeyPair, signRequest, type SignRequestInput } from '../../packages/registry-client/src/index.js';
import type { SignedRoutes } from '../app.js';
import type { PrismaClient } from '../generated/prisma/index.js';
import type { Clock } from '../lib/dbClock.js';
import { testApp } from './app.js';
import { testDb } from './db.js';
import { call, type Answer } from './http.js';
import { seedServer, type ServerStateName } from './serverFixtures.js';

/** The test app's `REGISTRY_PUBLIC_URL`. */
export const AUDIENCE = 'http://registry.test';

export interface TestServer {
  serverId: string;
  kid: string;
  privateKey: KeyObject;
}

/** A server in `state` whose one key is a fresh Ed25519 key in `keyState` (by SQL, not the operation under test). */
export async function seedSigningServer(
  id: string,
  state: ServerStateName = 'joined',
  keyState: 'active' | 'retired' | 'revoked' = 'active',
  db: PrismaClient = testDb,
): Promise<TestServer> {
  await seedServer(db, id, state);
  await db.serverKey.deleteMany({ where: { serverId: id } });
  return addSigningKey(id, keyState, db);
}

/** Adds a fresh Ed25519 key in `keyState` to server `id`. */
export async function addSigningKey(id: string, keyState: 'active' | 'retired' | 'revoked' = 'active', db: PrismaClient = testDb): Promise<TestServer> {
  const pair = await generateServerKeyPair();
  await db.serverKey.create({ data: { kid: pair.kid, serverId: id, publicJwk: pair.publicJwk as object, state: keyState } });
  return { serverId: id, kid: pair.kid, privateKey: createPrivateKey({ key: pair.privateJwk, format: 'jwk' }) };
}

/** The sample signed routes, as the acceptance tests mount them. */
export function sampleRoutes(router: import('express').Router, signed: SignedRoutes): void {
  router.post('/v1/test/echo', signed.requireServer(), (_req, res) => void res.status(204).end());
  router.post('/v1/names/test-echo', signed.requireServer(), (_req, res) => void res.status(204).end());
}

/** A test app with the sample signed routes. */
export function signedApp(opts: { env?: NodeJS.ProcessEnv; clock?: Clock; db?: PrismaClient } = {}): Express {
  return testApp({ ...opts, routes: sampleRoutes });
}

export type SignOverrides = Partial<Omit<SignRequestInput, 'privateKey'>>;

/** A token for `POST <path>` with `body`, signed by `server`; any input can be overridden. */
export function tokenFor(server: TestServer, path: string, body: string, over: SignOverrides = {}): Promise<string> {
  return signRequest({ serverId: server.serverId, kid: server.kid, privateKey: server.privateKey, registryUrl: AUDIENCE, method: 'POST', path, body, ...over });
}

/** Sends `POST <path>` with a JSON `body` and `Authorization: Amalit-Server <token>`. */
export function sendSigned(
  app: Express,
  path: string,
  body: string,
  token: string,
  headers: Record<string, string> = {},
): Promise<Answer> {
  return call(app, 'POST', path, { body, headers: { 'content-type': 'application/json', authorization: `Amalit-Server ${token}`, ...headers } });
}

/** The error code of an answer, or `null` for a 2xx. */
export function codeOf(answer: Answer): string | null {
  if (answer.status < 300) return null;
  return (JSON.parse(answer.text) as { error: { code: string } }).error.code;
}
