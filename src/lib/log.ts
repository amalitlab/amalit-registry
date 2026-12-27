import { pino, type Logger } from 'pino';
export const log: Logger = pino({ level: 'silent' });
export interface RequestLogFields { requestId: string; route: string; status: number; code: string; ms: number; server?: string }
export function redirectLogOutput(_stream: { write(line: string): void }): () => void { throw new Error('not implemented'); }
export function logRequest(_fields: RequestLogFields): void { throw new Error('not implemented'); }
