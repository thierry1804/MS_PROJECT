import type { AppPrismaClient } from "./db.js";
import { createNotification } from "./notifications.js";

const PORTFOLIO_ID = "default";

export class ProjectError extends Error {}

export interface NewProjectInput {
  code?: string;
  name?: string;
  description?: string;
  budget?: number;
  projectStart?: string;
  assigneeId?: string;
}

export interface AssignableUser {
  id: string;
  label: string;
}

/** Non-admin accounts, plus the caller ("assign to myself"). Exposes labels only. */
export async function listAssignableUsers(prisma: AppPrismaClient, actingUserId: string): Promise<AssignableUser[]> {
  const rows = await prisma.user.findMany({
    where: { OR: [{ role: { not: "admin" } }, { id: actingUserId }] },
    select: { id: true, name: true, email: true },
    orderBy: { createdAt: "asc" },
  });
  return rows.map((u) => ({ id: u.id, label: u.name || u.email }));
}

/**
 * Projects created here are unknown to sessions that loaded the portfolio
 * earlier; their next full-replace autosave would delete them. Remember the
 * revision each one appeared at so replacePortfolio can keep it. In memory:
 * single api replica, and the window only matters for already-open sessions.
 */
const createdAtRevision = new Map<string, number>();

/** Ids missing from a payload only because it predates their creation. */
export function unseenProjectIds(payloadRevision: number | undefined, payloadIds: string[]): string[] {
  const present = new Set(payloadIds);
  return [...createdAtRevision]
    .filter(([id, revision]) => !present.has(id) && (payloadRevision ?? 0) < revision)
    .map(([id]) => id);
}

/**
 * Creates a project and gives the assignee access to it. Needed server-side
 * because a member's portfolio save may only touch projects already granted.
 */
export async function createAssignedProject(prisma: AppPrismaClient, actingUserId: string, input: NewProjectInput) {
  const name = input.name?.trim();
  const code = input.code?.trim().toUpperCase();
  if (!name || !code) throw new ProjectError("Code et nom du projet requis.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.projectStart ?? "")) throw new ProjectError("Date de démarrage invalide.");

  const assignee = input.assigneeId
    ? await prisma.user.findUnique({ where: { id: input.assigneeId } })
    : null;
  if (!assignee || (assignee.role === "admin" && assignee.id !== actingUserId)) {
    throw new ProjectError("Utilisateur affecté invalide.");
  }

  const slug = code.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "") || "projet";
  const id = `${slug}-${Math.random().toString(36).slice(2, 8)}`;

  const meta = await prisma.$transaction(async (tx) => {
    const portfolio = await tx.portfolio.update({
      where: { id: PORTFOLIO_ID },
      data: { revision: { increment: 1 }, updatedAt: new Date() },
      select: { revision: true, updatedAt: true },
    });
    await tx.project.create({
      data: {
        id,
        portfolioId: PORTFOLIO_ID,
        code,
        name,
        description: input.description?.trim() ?? "",
        manager: assignee.name || assignee.email,
        status: "cadrage",
        health: "green",
        budget: Math.max(0, Number(input.budget) || 0),
        projectStart: input.projectStart!,
      },
    });
    await tx.projectAccess.create({ data: { userId: assignee.id, projectId: id, grantedBy: actingUserId } });
    createdAtRevision.set(id, portfolio.revision);
    return portfolio;
  });

  if (assignee.id !== actingUserId) {
    await createNotification(prisma, {
      userId: assignee.id,
      type: "project_access_granted",
      projectId: id,
      projectName: name,
    });
  }

  return { id, name, code, meta };
}
