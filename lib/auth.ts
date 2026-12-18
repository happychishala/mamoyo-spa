import { cookies } from "next/headers";
import {
  SESSION_COOKIE,
  SESSION_MAX_AGE_SECONDS,
  PENDING_COOKIE,
  PENDING_MAX_AGE_SECONDS,
  createSessionToken,
  verifySessionToken,
  createPendingToken,
  verifyPendingToken,
  type Session,
  type PendingAuth,
} from "./auth-token";
import { OUTLETS, type Outlet, type UserRole } from "./db";
import { getAllowedModules } from "./permissions";
import { readDb } from "./db";

export type { Session };

export async function getSession(): Promise<Session | null> {
  const store = await cookies();
  const session = verifySessionToken(store.get(SESSION_COOKIE)?.value);
  if (!session) return null;

  // The root "admin" owner account is virtual (authenticated by ADMIN_PASSWORD,
  // not stored in db.users), so it never has a matching user row.
  if (session.username === "admin") return session;

  const db = await readDb();
  const matchingUser = db.users.find((user) => user.username === session.username);
  if (!matchingUser || !matchingUser.active) return null;

  return {
    ...session,
    role: matchingUser.role as UserRole,
  };
}

export async function isAuthenticated(): Promise<boolean> {
  return (await getSession()) !== null;
}

/**
 * Guard for admin-only server actions. Server functions are reachable by
 * direct POST regardless of proxy protection, so every mutation that touches
 * back-office data must call this first.
 */
export async function requireAdmin(): Promise<Session> {
  const session = await getSession();
  if (!session) {
    throw new Error("Unauthorized: sign in to the back office to do this.");
  }
  return session;
}

/** POS outlets the signed-in user may sell from (empty when signed out). Users
 *  without an assignment get every outlet, except the Cafe Supervisor role,
 *  which keeps its original Café + Bar default. */
export async function getOutlets(): Promise<Outlet[]> {
  const session = await getSession();
  if (!session) return [];
  if (session.username === "admin") return OUTLETS;
  const user = (await readDb()).users.find((u) => u.username === session.username);
  return user?.outlets ?? (session.role === "Cafe Supervisor" ? ["Café", "Bar"] : OUTLETS);
}

/** Guard for actions restricted to specific roles. */
export async function requireRole(...roles: UserRole[]): Promise<Session> {
  const session = await requireAdmin();
  if (!roles.includes(session.role)) {
    throw new Error(`Unauthorized: this needs one of: ${roles.join(", ")}.`);
  }
  return session;
}

/** Guard for actions gated by module access rather than a fixed role, so custom
 *  roles (e.g. a "Chef" role) can be granted just the modules they need. */
export async function requireModule(module: string): Promise<Session> {
  const session = await requireAdmin();
  if (session.role === "Owner") return session;
  if (!(await canAccessModule(module, session.role))) {
    throw new Error(`Unauthorized: this needs access to the ${module} module.`);
  }
  return session;
}

export async function canAccessModule(module: string, role: UserRole): Promise<boolean> {
  const db = await readDb();
  const customRoles = db.roles ?? [];
  return getAllowedModules(customRoles, role).includes(module as never);
}

export async function startSession(session: Session): Promise<void> {
  const store = await cookies();
  store.set(SESSION_COOKIE, createSessionToken(session), {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: SESSION_MAX_AGE_SECONDS,
  });
}

export async function endSession(): Promise<void> {
  const store = await cookies();
  store.delete(SESSION_COOKIE);
}

// --- Half-authenticated 2FA step (between password and code) ---

export async function startPending(pending: PendingAuth): Promise<void> {
  const store = await cookies();
  store.set(PENDING_COOKIE, createPendingToken(pending), {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: PENDING_MAX_AGE_SECONDS,
  });
}

export async function getPending(): Promise<PendingAuth | null> {
  const store = await cookies();
  return verifyPendingToken(store.get(PENDING_COOKIE)?.value);
}

export async function endPending(): Promise<void> {
  const store = await cookies();
  store.delete(PENDING_COOKIE);
}
