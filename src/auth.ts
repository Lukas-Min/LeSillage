import { cache } from "react";
import NextAuth, { CredentialsSignin } from "next-auth";
import type { DefaultSession } from "next-auth";
import Google from "next-auth/providers/google";
import Facebook from "next-auth/providers/facebook";
import Credentials from "next-auth/providers/credentials";
import { eq } from "drizzle-orm";
import { DrizzleAdapter } from "@auth/drizzle-adapter";
import { db } from "@/db/client";
import {
  users,
  accounts,
  sessions,
  verificationTokens,
  type UserRole,
} from "@/db/schema";
import { getEnv } from "@/lib/env";
import { verifyPassword } from "@/lib/password";
import { auditLogSubject } from "@/lib/audit";
import {
  SESSION_MAX_AGE_REMEMBERED_S,
  applyRememberMeSession,
  consumeRememberMeChoice,
  hasBrowserSessionMarker,
} from "@/lib/remember-me";

const env = getEnv();
const ADMIN_EMAIL = env.ADMIN_EMAIL.toLowerCase();

export const getUserAuthState = cache(async (userId: string) => {
  const row = (
    await db()
      .select({
        id: users.id,
        email: users.email,
        role: users.role,
        sessionVersion: users.sessionVersion,
        deletedAt: users.deletedAt,
        archivedAt: users.archivedAt,
        emailVerified: users.emailVerified,
        themePreference: users.themePreference,
      })
      .from(users)
      .where(eq(users.id, userId))
  )[0];
  return row ?? null;
});

// Only ever promotes. Local dev shares the production database, so a dev
// ADMIN_EMAIL that differs from production's used to demote the real admin
// to CUSTOMER on a localhost sign-in, locking them out of /admin everywhere.
async function promoteAdmin(email: string | null | undefined, userId: string) {
  if (!email || email.toLowerCase() !== ADMIN_EMAIL) return;
  await db().update(users).set({ role: "ADMIN" }).where(eq(users.id, userId));
  return "ADMIN" as const;
}

// Single authorize() failure reason, surfaced as `error.code` in
// signInWithPassword's catch block (see auth-credentials-actions.ts) so the
// sign-in page can show a message instead of a generic crash. Every failure
// case — no such user, wrong password, deleted account, OAuth-only account,
// unverified email — shares this one code/message. Distinguishing them would
// let anyone probing the sign-in form with a real email confirm the account
// exists and learn its state, even though "no such user" vs "wrong password"
// alone were already merged; all failure branches must stay merged, not just
// those two.
class InvalidCredentialsError extends CredentialsSignin {
  code = "invalid-credentials";
}

export const { handlers, auth, signIn, signOut } = NextAuth({
  adapter: DrizzleAdapter(db(), {
    usersTable: users,
    accountsTable: accounts,
    sessionsTable: sessions,
    verificationTokensTable: verificationTokens,
  }),
  trustHost: true,
  session: { strategy: "jwt", maxAge: SESSION_MAX_AGE_REMEMBERED_S },
  pages: {
    signIn: "/sign-in",
  },
  providers: [
    ...(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
      ? [
          Google({
            clientId: env.GOOGLE_CLIENT_ID,
            clientSecret: env.GOOGLE_CLIENT_SECRET,
            allowDangerousEmailAccountLinking: true,
          }),
        ]
      : []),
    ...(env.FACEBOOK_CLIENT_ID && env.FACEBOOK_CLIENT_SECRET
      ? [
          Facebook({
            clientId: env.FACEBOOK_CLIENT_ID,
            clientSecret: env.FACEBOOK_CLIENT_SECRET,
            allowDangerousEmailAccountLinking: true,
            checks: ["state"],
          }),
        ]
      : []),
    Credentials({
      credentials: {
        email: { label: "Email", type: "email" },
        password: { label: "Password", type: "password" },
      },
      authorize: async (credentials) => {
        const email = String(credentials?.email ?? "").trim().toLowerCase();
        const password = String(credentials?.password ?? "");
        if (!email || !password) throw new InvalidCredentialsError();
        const user = (
          await db()
            .select()
            .from(users)
            .where(eq(users.email, email))
        )[0];
        if (!user) throw new InvalidCredentialsError();
        if (user.deletedAt) throw new InvalidCredentialsError();
        if (!user.passwordHash) throw new InvalidCredentialsError();
        if (!user.emailVerified) throw new InvalidCredentialsError();
        const ok = await verifyPassword(password, user.passwordHash);
        if (!ok) throw new InvalidCredentialsError();
        const role: UserRole = email === ADMIN_EMAIL ? "ADMIN" : user.role;
        return {
          id: user.id,
          email: user.email,
          name: user.name,
          image: user.image,
          role,
          sessionVersion: user.sessionVersion,
        };
      },
    }),
  ],
  callbacks: {
    async signIn({ user }) {
      if (!user.id) return true;
      const state = await getUserAuthState(user.id);
      if (state?.deletedAt) return false;
      if (state?.archivedAt) {
        // Logging back in is how an archived account cancels its own
        // scheduled deletion — this fires for every provider (OAuth and
        // Credentials alike both land here on a successful sign-in), so
        // there's no separate hook needed in the Credentials authorize().
        await db().update(users).set({ archivedAt: null }).where(eq(users.id, user.id));
        await auditLogSubject({
          actor: user.id,
          action: "ACCOUNT_UNARCHIVE",
          targetType: "user",
          targetId: user.id,
        });
      }
      if (user.email) await promoteAdmin(user.email, user.id);
      return true;
    },
    async jwt({ token, user }) {
      if (user) {
        token.sub = user.id;
        token.role = (user as { role?: UserRole }).role ?? "CUSTOMER";
        token.sessionVersion = (user as { sessionVersion?: number }).sessionVersion ?? 0;
        const rememberMe = await consumeRememberMeChoice();
        token.rememberMe = rememberMe;
        await applyRememberMeSession(rememberMe);
      }
      // Auth.js always writes a persistent session cookie. An unchecked box uses a
      // browser-session marker instead: closing the browser drops it, and the next
      // request ends the login. Returning null is what clears that cookie.
      if (token.rememberMe === false && !user && !(await hasBrowserSessionMarker())) return null;
      if (!token.sub) return token;
      // null, not {}: an empty token still yields a session with a truthy (empty)
      // user, so the layouts treated a revoked login as signed in with no id or role.
      const state = await getUserAuthState(token.sub);
      if (!state || state.deletedAt) return null;
      if (typeof token.sessionVersion === "number" && state.sessionVersion !== token.sessionVersion) {
        return null;
      }
      token.role = state.role;
      token.sessionVersion = state.sessionVersion;
      token.email = state.email;
      token.themePreference = state.themePreference;
      return token;
    },
    async session({ session, token }) {
      if (session.user && token.sub) {
        session.user.id = token.sub;
        (session.user as { role?: string }).role = (token.role as string) ?? "CUSTOMER";
        (session.user as { themePreference?: string | null }).themePreference =
          (token.themePreference as string | null) ?? null;
      }
      return session;
    },
  },
  events: {
    async createUser({ user }) {
      if (!user.id) return;
      await promoteAdmin(user.email, user.id);
    },
  },
});

export async function requireAdmin(): Promise<{ id: string; email: string }> {
  const session = await auth();
  if (!session?.user) throw new Error("UNAUTHORIZED");
  const role = (session.user as { role?: string }).role ?? "CUSTOMER";
  if (role !== "ADMIN") throw new Error("FORBIDDEN");
  return { id: session.user.id as string, email: session.user.email as string };
}

export async function requireActiveCustomer(): Promise<{ id: string; email: string; name: string | null }> {
  const session = await auth();
  if (!session?.user?.id) throw new Error("Please sign in");
  const state = await getUserAuthState(session.user.id);
  if (!state || state.deletedAt) throw new Error("Please sign in");
  return {
    id: state.id,
    email: state.email ?? session.user.email ?? "",
    name: session.user.name ?? null,
  };
}

declare module "next-auth" {
  interface Session {
    user: DefaultSession["user"] & { id: string; role?: UserRole };
  }
  interface User {
    role?: UserRole;
    sessionVersion?: number;
  }
}
