/**
 * The local API speaks the same HTTP shapes as the EduCore server, so the pages work unchanged:
 * problem details with a `code`, and validation problems with `errors: { field: [codes] }`.
 */

export interface ApiRequest {
  method: string;
  /** The path without the query, e.g. `/api/students/5`. */
  path: string;
  query: URLSearchParams;
  body: unknown;
}

export interface ApiResponse {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

/** Thrown by a handler to answer at once with this response. */
export class ApiError extends Error {
  constructor(readonly response: ApiResponse) {
    super(`HTTP ${response.status}`);
    this.name = 'ApiError';
  }
}

export const ok = (body: unknown): ApiResponse => ({ status: 200, body });
export const created = (body: unknown): ApiResponse => ({ status: 201, body });
export const noContent = (): ApiResponse => ({ status: 204, body: null });

/** A problem with a machine-readable code (and any extra fields). */
export function problem(
  status: number,
  title: string,
  extras: Record<string, unknown> = {},
): ApiResponse {
  return { status, body: { title, status, ...extras } };
}

export function validationProblem(errors: Record<string, string[]>, status = 400): ApiResponse {
  return {
    status,
    body: {
      title:
        status === 409
          ? 'The request conflicts with the current data.'
          : 'One or more values are invalid.',
      status,
      errors,
    },
  };
}

export const notFound = (): ApiResponse => problem(404, 'Not found.', { code: 'not_found' });

export const invalid = (field: string, code: string): ApiResponse =>
  validationProblem({ [field]: [code] });

/** A file to download (an export or a backup). */
export function file(data: Blob, fileName: string): ApiResponse {
  return {
    status: 200,
    body: data,
    headers: {
      'Content-Type': data.type || 'application/octet-stream',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
    },
  };
}
