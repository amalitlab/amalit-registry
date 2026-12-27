import type { Express, Router } from 'express';
import type { Config } from './config.js';
import type { PrismaClient } from './generated/prisma/index.js';
export function buildApp(_deps: { config: Config; db: PrismaClient }, _testRoutes?: (router: Router) => void): Express { throw new Error('not implemented'); }
