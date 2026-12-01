import { NextResponse } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { getMonthSummary } from "@/lib/expenses/service";

export const GET = withAuth(async (req) => {
  const now = new Date();
  const fallback = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  const month = new URL(req.url).searchParams.get("month") ?? fallback;
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    return NextResponse.json({ error: "month must be YYYY-MM" }, { status: 400 });
  }
  return NextResponse.json({ summary: await getMonthSummary(month) });
});
