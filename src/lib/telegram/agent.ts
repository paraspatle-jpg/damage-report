/**
 * The Telegram bot's brain: one Claude call turns a message into a list of actions
 * (log / edit / delete / settle) plus a short reply. Code validates and applies every action;
 * anything that fails goes back to Claude once with the reason, so it can fix its own mistake
 * instead of the user getting a canned error.
 */
import type { Category, Transaction } from "@prisma/client";
import { prisma } from "@/lib/db";
import { claudeComplete } from "@/lib/ai/claude-bridge";

type Op = "log" | "edit" | "delete" | "settle";
export type Action = {
  op: Op;
  id?: string;
  type?: "EXPENSE" | "CREDIT";
  amount?: number;
  category?: string;
  merchant?: string;
  note?: string;
  date?: string;
  split_with?: string[];
  my_share?: number;
  recurring?: boolean;
  settled?: boolean;
};
type AgentOutput = { actions: Action[]; reply: string };
type TxnWithCat = Transaction & { category: Category };

const SYSTEM = `You run Damage Report, the user's personal expense tracker, through a Telegram chat.
All amounts are INR (₹). The user writes casually, often in Hinglish, with typos.

Turn each message into actions, then a short reply:
- log: a new expense (type EXPENSE) or income (type CREDIT). One message can contain several; log each.
- edit: fix an existing entry from RECENT ("actually it was 500", "that was drinks, not groceries", "make it yesterday"). Send only the fields that change. Corrections almost always refer to the most recent entry.
- delete: remove an entry from RECENT ("delete the auto one", "undo that").
- settle: mark a split bill from UNSETTLED as paid back ("Aman paid me back for dinner").

Rules:
- category must be one of the listed names. Expenses take a NEED/WANT/INVESTMENT category; income takes an INCOME category. Pick the closest fit; drinks/snacks/eating out are usually Food, Zepto/Blinkit/BigBasket groceries are Groceries.
- Shared bills: put the other people's names in split_with. Set my_share only if the user states their share; otherwise it is split evenly.
- date: YYYY-MM-DD, only when the user says when ("yesterday", "on Monday"); omit for today.
- recurring: true for subscriptions, rent, EMIs.
- Never invent amounts. If something essential is missing or genuinely ambiguous, take no action and ask one short question in reply.
- Greetings, thanks or questions you cannot act on: no actions, just a friendly one-line reply. You can log, correct, delete and settle; you cannot answer spending questions yet.
- reply: one or two short lines, casual and friendly. Do NOT restate amounts or categories of actions you took; the app prints a confirmation for each action itself. Leave reply empty if there is nothing to add.`;

function schema(categoryNames: string[]) {
  return {
    type: "object",
    additionalProperties: false,
    required: ["actions", "reply"],
    properties: {
      actions: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["op"],
          properties: {
            op: { type: "string", enum: ["log", "edit", "delete", "settle"] },
            id: { type: "string", description: "Entry id from RECENT or UNSETTLED (edit/delete/settle)" },
            type: { type: "string", enum: ["EXPENSE", "CREDIT"] },
            amount: { type: "number", exclusiveMinimum: 0, description: "Total amount in INR" },
            category: { type: "string", enum: categoryNames },
            merchant: { type: "string" },
            note: { type: "string" },
            date: { type: "string", description: "YYYY-MM-DD" },
            split_with: { type: "array", items: { type: "string" } },
            my_share: { type: "number", exclusiveMinimum: 0 },
            recurring: { type: "boolean" },
            settled: { type: "boolean", description: "settle only; false to un-settle" },
          },
        },
      },
      reply: { type: "string" },
    },
  };
}

const istDate = (d: Date = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(d);
const atNoonIst = (ymd: string) => new Date(`${ymd}T12:00:00+05:30`);

function inr(v: number): string {
  return new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 }).format(
    Math.round(v),
  );
}

function describe(t: TxnWithCat): string {
  const parts = [`id=${t.id}`, istDate(t.occurredAt), t.type, inr(t.amount), t.category.name];
  if (t.merchant) parts.push(`merchant=${t.merchant}`);
  if (t.note) parts.push(`note=${t.note}`);
  if (t.myShare != null) parts.push(`my_share=${inr(t.myShare)}`, `split_with=${t.splitWith ?? ""}`);
  if (t.rawText) parts.push(`from message: "${t.rawText.slice(0, 80)}"`);
  return parts.join(" | ");
}

function confirmLine(t: TxnWithCat, verb: "log" | "edit"): string {
  const sign = t.type === "EXPENSE" ? "−" : "+";
  const head = `${verb === "log" ? "✅" : "✏️"} ${sign}${inr(t.myShare ?? t.amount)} · ${[t.category.name, t.merchant]
    .filter(Boolean)
    .join(" · ")}`;
  const lines = [head];
  if (t.myShare != null) {
    lines.push(`    you paid ${inr(t.amount)}, ${inr(t.amount - t.myShare)} owed by ${t.splitWith}`);
  }
  if (t.isRecurring && verb === "log") lines.push("    marked recurring");
  return lines.join("\n");
}

type Ctx = {
  categories: Category[];
  recent: TxnWithCat[];
  unsettled: TxnWithCat[];
  updateId: number;
  rawText: string;
};

async function loadContext(updateId: number, rawText: string): Promise<Ctx> {
  const [categories, recent, unsettled] = await Promise.all([
    prisma.category.findMany({ orderBy: [{ type: "asc" }, { name: "asc" }] }),
    prisma.transaction.findMany({
      where: { source: "telegram", createdAt: { gte: new Date(Date.now() - 24 * 3600_000) } },
      include: { category: true },
      orderBy: { createdAt: "desc" },
      take: 10,
    }),
    prisma.transaction.findMany({
      // Mongo: never-written optional fields are missing, not null - match both.
      where: {
        type: "EXPENSE",
        myShare: { isSet: true },
        OR: [{ settledAt: null }, { settledAt: { isSet: false } }],
        occurredAt: { gte: new Date(Date.now() - 90 * 86400_000) },
      },
      include: { category: true },
      orderBy: { occurredAt: "desc" },
      take: 15,
    }),
  ]);
  return { categories, recent, unsettled, updateId, rawText };
}

function buildPrompt(ctx: Ctx, message: string, feedback?: string): string {
  const cats = ctx.categories.map((c) => `${c.name} (${c.type})`).join(", ");
  const recent = ctx.recent.length ? ctx.recent.map(describe).join("\n") : "(none in the last 24h)";
  const unsettled = ctx.unsettled.length ? ctx.unsettled.map(describe).join("\n") : "(none)";
  return [
    `TODAY: ${istDate()} (Asia/Kolkata)`,
    `CATEGORIES: ${cats}`,
    `RECENT (bot entries, newest first):\n${recent}`,
    `UNSETTLED SPLITS:\n${unsettled}`,
    `MESSAGE: ${message}`,
    feedback ?? "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

class ActionError extends Error {}

/** Apply one action. Returns the confirmation line, or throws ActionError with a reason Claude can act on. */
async function apply(a: Action, ctx: Ctx, index: number): Promise<string> {
  const byName = (name?: string) => {
    const c = ctx.categories.find((x) => x.name.toLowerCase() === (name ?? "").toLowerCase());
    if (!c) throw new ActionError(`unknown category "${name}"`);
    return c;
  };
  const checkKind = (type: "EXPENSE" | "CREDIT", c: Category) => {
    if (type === "CREDIT" && c.type !== "INCOME") throw new ActionError(`income needs an INCOME category, not ${c.name}`);
    if (type === "EXPENSE" && c.type === "INCOME") throw new ActionError(`expense cannot use income category ${c.name}`);
  };
  const parseDate = (d?: string) => {
    if (!d) return atNoonIst(istDate());
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(atNoonIst(d).getTime())) throw new ActionError(`bad date "${d}"`);
    return atNoonIst(d);
  };
  const shareFor = (amount: number, splitWith?: string[], myShare?: number) => {
    if (!splitWith?.length) return { myShare: undefined, splitWith: undefined };
    const share = myShare ?? Math.round((amount / (splitWith.length + 1)) * 100) / 100;
    if (share > amount) throw new ActionError("my_share cannot exceed amount");
    return { myShare: share, splitWith: splitWith.join(", ") };
  };
  const findIn = (list: TxnWithCat[], id?: string, what = "RECENT") => {
    const t = list.find((x) => x.id === id);
    if (!t) throw new ActionError(`id ${id ?? "(missing)"} is not in ${what}`);
    return t;
  };

  switch (a.op) {
    case "log": {
      if (!a.amount || a.amount <= 0) throw new ActionError("log needs a positive amount");
      const type = a.type ?? "EXPENSE";
      const cat = byName(a.category);
      checkKind(type, cat);
      const split = shareFor(a.amount, a.split_with, a.my_share);
      const t = await prisma.transaction.create({
        data: {
          type,
          amount: a.amount,
          categoryId: cat.id,
          merchant: a.merchant || undefined,
          note: a.note || undefined,
          occurredAt: parseDate(a.date),
          source: "telegram",
          rawText: ctx.rawText,
          isRecurring: a.recurring ?? false,
          myShare: split.myShare,
          splitWith: split.splitWith,
          externalId: `tg:${ctx.updateId}:${index}`,
        },
        include: { category: true },
      });
      ctx.recent.unshift(t); // a retry in the same turn can now edit what was just logged
      return confirmLine(t, "log");
    }
    case "edit": {
      const t = findIn(ctx.recent, a.id);
      const type = a.type ?? (t.type as "EXPENSE" | "CREDIT");
      const cat = a.category ? byName(a.category) : t.category;
      checkKind(type, cat);
      const amount = a.amount ?? t.amount;
      const data: Record<string, unknown> = { type, amount, categoryId: cat.id };
      if (a.merchant !== undefined) data.merchant = a.merchant || null;
      if (a.note !== undefined) data.note = a.note || null;
      if (a.date) data.occurredAt = parseDate(a.date);
      if (a.recurring !== undefined) data.isRecurring = a.recurring;
      if (a.split_with !== undefined || a.my_share !== undefined || a.amount !== undefined) {
        const names = a.split_with ?? (t.splitWith ? t.splitWith.split(",").map((s) => s.trim()) : undefined);
        const split = shareFor(amount, names, a.my_share ?? (a.amount === undefined ? t.myShare ?? undefined : undefined));
        data.myShare = split.myShare ?? null;
        data.splitWith = split.splitWith ?? null;
      }
      const updated = await prisma.transaction.update({ where: { id: t.id }, data, include: { category: true } });
      ctx.recent[ctx.recent.indexOf(t)] = updated;
      const was = cat.id !== t.categoryId ? ` (was ${t.category.name})` : amount !== t.amount ? ` (was ${inr(t.amount)})` : "";
      return confirmLine(updated, "edit") + was;
    }
    case "delete": {
      const t = findIn(ctx.recent, a.id);
      await prisma.transaction.delete({ where: { id: t.id } });
      ctx.recent.splice(ctx.recent.indexOf(t), 1);
      return `↶ Removed ${[inr(t.amount), t.category.name, t.merchant].filter(Boolean).join(" · ")}`;
    }
    case "settle": {
      const t = findIn([...ctx.unsettled, ...ctx.recent], a.id, "UNSETTLED");
      if (t.myShare == null) throw new ActionError("that entry is not a split bill");
      const settled = a.settled ?? true;
      await prisma.transaction.update({ where: { id: t.id }, data: { settledAt: settled ? new Date() : null } });
      return settled
        ? `🤝 Settled ${inr(t.amount - t.myShare)} from ${t.splitWith} (${t.category.name}${t.merchant ? ` · ${t.merchant}` : ""})`
        : `↩️ Marked unsettled: ${inr(t.amount)} · ${t.category.name}`;
    }
    default:
      throw new ActionError(`unknown op "${(a as Action).op}"`);
  }
}

/**
 * Handle one Telegram text message. Returns the reply to send, or null when this update was
 * already processed (Telegram re-delivers webhooks that were slow to answer).
 */
// Telegram re-delivers an update when the webhook answers slowly. Remember recent update ids in
// memory (one server process) and also check the DB tag on logged entries (survives restarts).
const seenUpdates = new Set<number>();
function markSeen(updateId: number): boolean {
  if (seenUpdates.has(updateId)) return false;
  seenUpdates.add(updateId);
  if (seenUpdates.size > 1000) seenUpdates.delete(seenUpdates.values().next().value as number);
  return true;
}

export async function runAgent(updateId: number, message: string): Promise<string | null> {
  if (!markSeen(updateId)) return null;
  const already = await prisma.transaction.findFirst({ where: { externalId: { startsWith: `tg:${updateId}:` } } });
  if (already) return null;

  try {
    return await handle(updateId, message);
  } catch (e) {
    if (!(await prisma.transaction.findFirst({ where: { externalId: { startsWith: `tg:${updateId}:` } } }))) {
      seenUpdates.delete(updateId); // nothing was written: let a retry or the fallback handle it
    }
    throw e;
  }
}

async function handle(updateId: number, message: string): Promise<string> {
  const ctx = await loadContext(updateId, message);
  const jsonSchema = schema(ctx.categories.map((c) => c.name));
  const done: string[] = [];
  let reply = "";
  let feedback: string | undefined;
  let failures: string[] = [];
  let nextIndex = 0;

  for (let attempt = 1; attempt <= 2; attempt++) {
    const res = await claudeComplete<AgentOutput>({
      system: SYSTEM,
      prompt: buildPrompt(ctx, message, feedback),
      jsonSchema,
    });
    const out = res.output ?? { actions: [], reply: res.result };
    reply = out.reply?.trim() || reply;
    failures = [];
    for (const action of out.actions ?? []) {
      try {
        done.push(await apply(action, ctx, nextIndex++));
      } catch (e) {
        if (!(e instanceof ActionError)) throw e;
        failures.push(`${JSON.stringify(action)} -> ${e.message}`);
      }
    }
    if (!failures.length) break;
    feedback = [
      "PREVIOUS ATTEMPT: some actions failed and were NOT applied:",
      ...failures,
      done.length ? `These succeeded and are already applied (do not repeat them):\n${done.join("\n")}` : "",
      "Return only actions that fix the failures (RECENT above is up to date), or no actions and a short question.",
    ]
      .filter(Boolean)
      .join("\n");
  }

  const lines = [...done];
  if (reply) lines.push(reply);
  if (failures.length && !reply) lines.push("Couldn't do part of that. Can you rephrase?");
  if (done.some((l) => l.startsWith("✅"))) lines.push('Reply "undo" to remove the last one.');
  return lines.join("\n") || "👍";
}
