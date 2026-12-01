import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { withAuth } from "@/lib/auth/guards";

const patchSchema = z.object({ settled: z.boolean() });

export const PATCH = withAuth<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const { id } = await params;
  const parsed = patchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "body must be { settled: boolean }" }, { status: 400 });

  const existing = await prisma.transaction.findUnique({ where: { id } });
  if (!existing) return NextResponse.json({ error: "not found" }, { status: 404 });
  if (existing.myShare == null) {
    return NextResponse.json({ error: "not a split transaction" }, { status: 400 });
  }
  const txn = await prisma.transaction.update({
    where: { id },
    data: { settledAt: parsed.data.settled ? existing.settledAt ?? new Date() : null },
  });
  return NextResponse.json({ txn });
});

export const DELETE = withAuth<{ params: Promise<{ id: string }> }>(async (_req, { params }) => {
  const { id } = await params;
  await prisma.transaction.delete({ where: { id } });
  return NextResponse.json({ ok: true });
});
