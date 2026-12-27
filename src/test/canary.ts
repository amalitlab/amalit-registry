export interface Captured { logs: string; stdout: string; stderr: string; reports: string }
export async function captureOutput(_fn: () => Promise<void> | void): Promise<Captured> { throw new Error('not implemented'); }
export function markerForms(_marker: string): string[] { throw new Error('not implemented'); }
export function expectNoMarkers(_captured: Captured, _markers: string[]): void { throw new Error('not implemented'); }
