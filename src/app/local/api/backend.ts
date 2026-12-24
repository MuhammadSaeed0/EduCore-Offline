import type { Database } from '../db/sql';
import { Clock, RequestContext, SessionStore, SessionUser } from './context';
import { isFeatureEnabled } from './features';
import { ApiError, ApiRequest, ApiResponse, problem } from './http';
import { permissionInfo, refusal } from './permissions';
import { Gate, Router } from './router';
import { readSessionUser } from './session';

/** A failure answer from inside the transaction: undoes the request's changes, then answers. */
class Refused extends Error {
  constructor(readonly response: ApiResponse) {
    super('refused');
  }
}

/**
 * The local server: answers the app's `/api` requests from the database on this device, with the
 * same routes, checks and answers as the EduCore server. Each request runs in one transaction; a
 * failure answer (4xx/5xx) undoes whatever the request changed, unless it says to keep it.
 */
export class LocalBackend {
  constructor(
    private readonly db: Database,
    private readonly router: Router,
    private readonly clock: Clock,
    private readonly session: SessionStore,
  ) {}

  async handle(request: ApiRequest): Promise<ApiResponse> {
    const match = this.router.match(request.method, request.path);
    if (match === null) {
      return problem(404, 'Not found.', { code: 'not_found' });
    }
    if (match === 'methodNotAllowed') {
      return problem(405, 'Method not allowed.');
    }
    const { route, params } = match;
    try {
      if (route.gate.noTransaction) {
        const ctx = await this.context(this.db);
        return (await this.refusal(ctx, route.gate)) ?? (await route.handler(ctx, params, request));
      }
      return await this.db.transaction(async (tx) => {
        const ctx = await this.context(tx);
        const refused = await this.refusal(ctx, route.gate);
        if (refused) {
          throw new Refused(refused);
        }
        const response = await route.handler(ctx, params, request);
        if (response.status >= 400 && !(response as KeepChanges).keepChanges) {
          throw new Refused(response);
        }
        return response;
      });
    } catch (error) {
      if (error instanceof Refused || error instanceof ApiError) {
        return error.response;
      }
      console.error('Local API error', request.method, request.path, error);
      return problem(500, 'Something went wrong on this device.', { code: 'local_error' });
    }
  }

  private async context(db: Parameters<typeof readSessionUser>[0]): Promise<RequestContext> {
    const user: SessionUser | null = await readSessionUser(db, this.session);
    return new RequestContext(db, user, this.clock, this.session);
  }

  /** The answer when the gate refuses the request, as the server's filters (in their order). */
  private async refusal(ctx: RequestContext, gate: Gate): Promise<ApiResponse | null> {
    if (gate.anonymous) {
      return null;
    }
    const user = ctx.user;
    if (!user) {
      return problem(401, 'Unauthorized.');
    }
    if (gate.roles && !gate.roles.includes(user.role)) {
      return problem(403, 'Forbidden.');
    }
    for (const key of gate.features ?? []) {
      if (!(await isFeatureEnabled(ctx, key))) {
        return problem(403, 'This feature is switched off for the centre.', {
          code: 'feature_disabled',
          feature: key,
        });
      }
    }
    if (user.role !== 'Manager') {
      for (const permission of gate.permissions ?? []) {
        if ((user.permissions & permission) !== permission) {
          return problem(403, 'This account does not have the permission this needs.', {
            code: 'permission_denied',
            permission: permissionInfo(permission).key,
            message: refusal(permission),
          });
        }
      }
    }
    return null;
  }
}

/** A failure answer whose changes are kept (e.g. counting a wrong password). */
export interface KeepChanges extends ApiResponse {
  keepChanges: true;
}

export function keepingChanges(response: ApiResponse): KeepChanges {
  return { ...response, keepChanges: true };
}
