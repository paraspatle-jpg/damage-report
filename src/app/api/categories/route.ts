import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { withAuth } from "@/lib/auth/guards";

export const GET = withAuth(async () => {
  const categories = await prisma.category.findMany({
    orderBy: [{ type: "asc" }, { name: "asc" }],
    select: { id: true, name: true, type: true, isFixed: true, budget: true },
  });
  return NextResponse.json({ categories });
});
