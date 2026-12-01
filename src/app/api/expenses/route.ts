import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { withAuth } from "@/lib/auth/guards";

const createSchema = z.object({
  type: z.enum(["EXPENSE", "CREDIT", "TRANSFER"]),
  amount: z.number().positive(),
  categoryId: z.string().min(1),
  merchant: z.string().trim().optional().transform((v) => (v ? v : undefined)),
  note: z.string().trim().optional().transform((v) => (v ? v : undefined)),
  occurredAt: z.string().min(1),
  isRecurring: z.boolean().optional(),
  myShare: z.number().positive().optional(),
  splitWith: z.string().trim().optional().transform((v) => (v ? v : undefined)),
});

const listSchema = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  category: z.string().trim().min(1).optional(),
  type: z.enum(["EXPENSE", "CREDIT", "TRANSFER"]).optional(),
  unsettled: z.enum(["true", "false"]).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

/** List transactions, newest first. Dates are inclusive YYYY-MM-DD. */
export const GET = withAuth(async (req) => {
  const params = Object.fromEntries(new URL(req.url).searchParams);
  const parsed = listSchema.safeParse(params);
  if (!parsed.success) return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
  const { from, to, category, type, unsettled, limit } = parsed.data;

  const occurredAt: { gte?: Date; lt?: Date } = {};
  if (from) occurredAt.gte = new Date(`${from}T00:00:00`);
  if (to) {
    const end = new Date(`${to}T00:00:00`);
    end.setDate(end.getDate() + 1);
    occurredAt.lt = end;
  }

  const txns = await prisma.transaction.findMany({
    where: {
      ...(from || to ? { occurredAt } : {}),
      ...(type ? { type } : {}),
      ...(category ? { category: { name: { equals: category, mode: "insensitive" } } } : {}),
      // Mongo: never-written optional fields are *missing*, not null - match both.
      ...(unsettled === "true"
        ? { myShare: { isSet: true }, OR: [{ settledAt: null }, { settledAt: { isSet: false } }] }
        : {}),
    },
    include: { category: { select: { name: true, type: true } } },
    orderBy: { occurredAt: "desc" },
    take: limit,
  });
  return NextResponse.json({ txns });
});

export const POST = withAuth(async (req) => {
  const body = await req.json();
  const parsed = createSchema.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });

  const { occurredAt, myShare, ...rest } = parsed.data;
  const date = new Date(occurredAt);
  if (Number.isNaN(date.getTime())) {
    return NextResponse.json({ error: "Invalid date" }, { status: 400 });
  }
  if (myShare != null && myShare > rest.amount) {
    return NextResponse.json({ error: "myShare cannot exceed amount" }, { status: 400 });
  }

  const category = await prisma.category.findUnique({ where: { id: rest.categoryId } });
  if (!category) return NextResponse.json({ error: "Unknown category" }, { status: 400 });

  const txn = await prisma.transaction.create({
    data: { ...rest, myShare, occurredAt: date, source: "manual" },
  });
  return NextResponse.json({ txn }, { status: 201 });
});
