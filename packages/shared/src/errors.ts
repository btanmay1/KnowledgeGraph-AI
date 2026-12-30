export class AppError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details?: unknown) { super(message); }
}
export const notFound = (what: string) => new AppError(404, 'not_found', `${what} not found`);
export const badRequest = (m: string, details?: unknown) => new AppError(400, 'bad_request', m, details);
export const forbidden = (m = 'You do not have permission to do this') => new AppError(403, 'forbidden', m);
export const conflict = (m: string) => new AppError(409, 'conflict', m);
/** Retrying cannot help: corrupt file, unsupported content. */
export class PermanentError extends Error {}
