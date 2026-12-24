import type { ApiRequest, ApiResponse } from './http';
import type { RequestContext, Role } from './context';

export type RouteParams = Record<string, string>;

export type Handler = (
  ctx: RequestContext,
  params: RouteParams,
  request: ApiRequest,
) => Promise<ApiResponse>;

/** Who may call a route, checked in this order: signed in and role, features, permissions. */
export interface Gate {
  /** Callable signed out (sign-in, the centre's name and look). */
  anonymous?: boolean;
  roles?: readonly Role[];
  /** Every one must be on (403 `feature_disabled`). */
  features?: readonly string[];
  /** Every one is needed by an employee (403 `permission_denied`); managers pass. */
  permissions?: readonly number[];
  /** Runs outside the request transaction (the restore, which replaces the database file). */
  noTransaction?: boolean;
}

export const Roles = {
  manager: ['Manager'],
  staff: ['Manager', 'Employee'],
  staffOrTeacher: ['Manager', 'Employee', 'Teacher'],
  teacher: ['Teacher'],
} as const satisfies Record<string, readonly Role[]>;

export interface Route {
  method: string;
  segments: string[];
  gate: Gate;
  handler: Handler;
}

/**
 * Routes like the server's: `/api/students/:id`. A parameter called `id` or ending in `Id` matches
 * whole positive numbers only (as `{id:int}`); others match any one segment.
 */
export class Router {
  private readonly routes: Route[] = [];

  add(method: string, pattern: string, gate: Gate, handler: Handler): this {
    this.routes.push({ method, segments: split(pattern), gate, handler });
    return this;
  }

  get(pattern: string, gate: Gate, handler: Handler): this {
    return this.add('GET', pattern, gate, handler);
  }

  post(pattern: string, gate: Gate, handler: Handler): this {
    return this.add('POST', pattern, gate, handler);
  }

  put(pattern: string, gate: Gate, handler: Handler): this {
    return this.add('PUT', pattern, gate, handler);
  }

  delete(pattern: string, gate: Gate, handler: Handler): this {
    return this.add('DELETE', pattern, gate, handler);
  }

  /** The route for the request and its parameters; `methodNotAllowed` when only the method is wrong. */
  match(
    method: string,
    path: string,
  ): { route: Route; params: RouteParams } | 'methodNotAllowed' | null {
    const parts = split(path);
    let pathMatched = false;
    for (const route of this.routes) {
      const params = matchSegments(route.segments, parts);
      if (!params) {
        continue;
      }
      if (route.method === method) {
        return { route, params };
      }
      pathMatched = true;
    }
    return pathMatched ? 'methodNotAllowed' : null;
  }
}

function split(path: string): string[] {
  return path.split('/').filter((part) => part.length > 0);
}

function matchSegments(pattern: string[], parts: string[]): RouteParams | null {
  if (pattern.length !== parts.length) {
    return null;
  }
  const params: RouteParams = {};
  for (let i = 0; i < pattern.length; i++) {
    const expected = pattern[i];
    const actual = decodeURIComponent(parts[i]);
    if (expected.startsWith(':')) {
      const name = expected.slice(1);
      if ((name === 'id' || name.endsWith('Id')) && !/^[1-9]\d{0,9}$/.test(actual)) {
        return null;
      }
      params[name] = actual;
    } else if (expected !== actual) {
      return null;
    }
  }
  return params;
}

/** A route parameter as a number (the router already made sure it is one). */
export function idParam(params: RouteParams, name = 'id'): number {
  return Number(params[name]);
}
