import type { FastifyReply, FastifyRequest } from 'fastify';
import { AuthService, SESSION_COOKIE_NAME } from './AuthService.js';
import { parseCookieHeader } from './cookies.js';
import { hasGlobalPermission, type GlobalPermissionContext } from './rbac.js';
import type { AuthActor, GlobalPermission } from './types.js';

declare module 'fastify' {
  interface FastifyRequest {
    actor?: AuthActor;
    authAccountDisabled?: boolean;
  }
}

export function getGuestActor(): AuthActor {
  return {
    kind: 'guest',
    displayName: 'Guest',
    globalRole: 'guest',
    teamId: null,
  };
}

export async function resolveRequestActor(
  req: FastifyRequest,
  authService?: AuthService,
): Promise<{ actor: AuthActor; disabled: boolean }> {
  if (!authService) {
    const actor = getGuestActor();
    req.actor = actor;
    return { actor, disabled: false };
  }

  if (req.actor !== undefined) {
    return { actor: req.actor, disabled: Boolean(req.authAccountDisabled) };
  }

  const cookies = parseCookieHeader(req.headers.cookie);
  const token = cookies[SESSION_COOKIE_NAME];
  const resolved = await authService.resolveActorFromToken(token);
  req.actor = resolved.actor;
  req.authAccountDisabled = Boolean(resolved.disabled);
  return { actor: resolved.actor, disabled: Boolean(resolved.disabled) };
}

export async function requireAuthenticatedUser(
  req: FastifyRequest,
  reply: FastifyReply,
  authService: AuthService | undefined,
  authEnabled: boolean,
): Promise<AuthActor | null> {
  const { actor, disabled } = await resolveRequestActor(req, authService);
  if (disabled) {
    await reply.code(401).send({
      error: { code: 'ACCOUNT_DISABLED', message: 'User account is disabled' },
    });
    return null;
  }
  if (authEnabled && actor.kind !== 'user') {
    await reply.code(401).send({
      error: { code: 'AUTH_REQUIRED', message: 'Authentication required' },
    });
    return null;
  }
  return actor;
}

export async function requireGlobalPermission(
  req: FastifyRequest,
  reply: FastifyReply,
  authService: AuthService | undefined,
  permission: GlobalPermission,
  context: GlobalPermissionContext = {},
): Promise<AuthActor | null> {
  const { actor, disabled } = await resolveRequestActor(req, authService);
  if (disabled) {
    await reply.code(401).send({
      error: { code: 'ACCOUNT_DISABLED', message: 'User account is disabled' },
    });
    return null;
  }
  const authEnabled = context.authEnabled ?? true;
  if (authEnabled && actor.kind !== 'user') {
    await reply.code(401).send({
      error: { code: 'AUTH_REQUIRED', message: 'Authentication required' },
    });
    return null;
  }
  if (!hasGlobalPermission(actor, permission, context)) {
    await reply.code(403).send({
      error: { code: 'FORBIDDEN', message: `Missing permission: ${permission}` },
    });
    return null;
  }
  return actor;
}
