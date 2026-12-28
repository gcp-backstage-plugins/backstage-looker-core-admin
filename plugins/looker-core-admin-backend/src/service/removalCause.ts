/**
 * Why a seat is removed, decided when the removal is filed and kept with it: whoever writes it later (a retry, the
 * sync) does not change it (#17).
 */
export type RemovalCause =
  | 'replacement'
  | 'removal'
  | 'own'
  | 'departure'
  | 'inactivity';

/** The cause of a removal filed by `actor`, when it is not a replacement. */
export function causeOfRemoval(actor: string, target: string): RemovalCause {
  if (actor === target) return 'own';
  // The jobs that file removals of their own (the offboarding of `looker-sync`, `looker-activity`).
  if (actor === 'system:looker-sync') return 'departure';
  if (actor === 'system:looker-activity') return 'inactivity';
  return 'removal';
}
