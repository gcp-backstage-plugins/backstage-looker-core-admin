/** What the views share to put values and errors into words. */
import { LookerApiError } from '../api';

export const day = (iso: string | null | undefined) =>
  iso ? iso.slice(0, 10) : '';

export const plural = (n: number, word: string) =>
  `${n} ${word}${n === 1 ? '' : 's'}`;

export interface ErrorText {
  code: string;
  message: string;
  status?: number;
  /** The refused fields as a list; other answers carry an object (gcp-core: `{ userEntityRef }`). */
  details?: unknown;
}

/** "justification: Required", one per refused field. */
export const fieldErrors = ({ details }: ErrorText) =>
  Array.isArray(details)
    ? details.map(d => `${d.path}: ${d.message}`).join('; ')
    : '';

export function errorText(e: unknown): ErrorText {
  if (e instanceof LookerApiError) {
    return {
      code: e.code,
      message: e.message,
      status: e.status,
      details: e.details,
    };
  }
  return {
    code: 'UNKNOWN',
    message: e instanceof Error ? e.message : String(e),
  };
}
