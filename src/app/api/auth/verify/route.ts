import { NextResponse } from "next/server";
import { z } from "zod";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/db";
import { getAuthedUser } from "@/lib/auth/guards";

/**
 * Check an email + password WITHOUT creating a session (no cookies, no refresh token).
 * Used by trusted services (the remote MCP server's login page) that present their own
 * API key. Rate-limited per key so it cannot be used to guess passwords.
 */
const schema = z.object({ email: z.string().email(), password: z.string().min(1).max(200) });

const WINDOW_MS = 10 * 60_000;
const MAX_ATTEMPTS = 10;
const attempts = new Map<string, number[]>();

export async function POST(req: Request) {
  const caller = await getAuthedUser(req);
  if (!caller || caller.via !== "api_key") {
    return NextResponse.json({ error: "API key required" }, { status: 401 });
  }

  const now = Date.now();
  const recent = (attempts.get(caller.id) ?? []).filter((t) => now - t < WINDOW_MS);
  if (recent.length >= MAX_ATTEMPTS) {
    return NextResponse.json({ error: "too many attempts, try again later" }, { status: 429 });
  }
  recent.push(now);
  attempts.set(caller.id, recent);

  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "invalid" }, { status: 400 });

  const user = await prisma.user.findUnique({ where: { email: parsed.data.email.toLowerCase() } });
  // Compare against a dummy hash when the user is unknown so timing does not reveal which emails exist.
  const hash = user?.passwordHash ?? "$2b$12$Lxu8FiS/7aPQO0mKyD2ZnuS0NojEZgJUjnbpTJeb1/62bWCkssxPS";
  const ok = await bcrypt.compare(parsed.data.password, hash);
  if (!user || !ok) return NextResponse.json({ ok: false }, { status: 401 });

  attempts.set(caller.id, recent.slice(0, -1)); // successful logins do not count against the limit
  return NextResponse.json({ ok: true, userId: user.id, email: user.email });
}
