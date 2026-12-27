/**
 * What the operator sees of a server key: its kid (a public thumbprint, never a key), its state and the two dates the registry's
 * own clock set (`created_at`, `retired_at`: the database sets both, so a thief cannot backdate them). The dates are for
 * RECOGNISING a key (one added after the theft is suspect), never for judging a key "old enough" to revoke (#74).
 */
export interface KeyInfo {
  kid: string;
  state: 'active' | 'retired';
  createdAt: Date;
  retiredAt: Date | null;
}

/** `active <kid> created <ISO>` or `retired <kid> created <ISO> retired <ISO>`. */
export function keyLine(k: KeyInfo): string {
  const created = `${k.state} ${k.kid} created ${k.createdAt.toISOString()}`;
  return k.state === 'retired' && k.retiredAt ? `${created} retired ${k.retiredAt.toISOString()}` : created;
}
