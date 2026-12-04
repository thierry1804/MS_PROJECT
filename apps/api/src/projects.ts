import type { Prisma } from "@prisma/client";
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

const demandCreatedAtRevision = new Map<string, number>();

/** Ids missing from a payload only because it predates their creation. */
export function unseenProjectIds(payloadRevision: number | undefined, payloadIds: string[]): string[] {
  return unseenIds(createdAtRevision, payloadRevision, payloadIds);
}

export function unseenDemandIds(payloadRevision: number | undefined, payloadIds: string[]): string[] {
  return unseenIds(demandCreatedAtRevision, payloadRevision, payloadIds);
}

function unseenIds(created: Map<string, number>, payloadRevision: number | undefined, payloadIds: string[]): string[] {
  const present = new Set(payloadIds);
  return [...created]
    .filter(([id, revision]) => !present.has(id) && (payloadRevision ?? 0) < revision)
    .map(([id]) => id);
}

function newProjectId(code: string): string {
  const slug = code.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "") || "projet";
  return `${slug}-${Math.random().toString(36).slice(2, 8)}`;
}

interface ProjectSeed {
  id: string;
  code: string;
  name: string;
  description: string;
  manager: string;
  budget: number;
  projectStart: string;
  sourceDemandId?: string;
  strategicAxis?: string | null;
}

/** Inserts an empty project, grants `assigneeId` access to it and bumps the portfolio revision. */
async function insertProject(
  tx: Prisma.TransactionClient,
  actingUserId: string,
  assigneeId: string,
  seed: ProjectSeed,
) {
  const portfolio = await tx.portfolio.update({
    where: { id: PORTFOLIO_ID },
    data: { revision: { increment: 1 }, updatedAt: new Date() },
    select: { revision: true, updatedAt: true },
  });
  await tx.project.create({ data: { ...seed, portfolioId: PORTFOLIO_ID, status: "cadrage", health: "green" } });
  await tx.projectAccess.create({ data: { userId: assigneeId, projectId: seed.id, grantedBy: actingUserId } });
  createdAtRevision.set(seed.id, portfolio.revision);
  return portfolio;
}

/**
 * Turns an approved demand into a project owned by the caller. Server-side
 * because a member's portfolio save can neither add a project nor edit demands.
 */
export async function convertDemandToProject(
  prisma: AppPrismaClient,
  actingUserId: string,
  demandId: string,
  today: string,
) {
  const demand = await prisma.demand.findUnique({ where: { id: demandId } });
  if (!demand) throw new ProjectError("Demande introuvable.");
  if (demand.stage !== "approuvee") throw new ProjectError("Seule une demande approuvée peut être convertie.");

  const code = demand.title.slice(0, 3).toUpperCase();
  const id = newProjectId(demand.title.slice(0, 8));
  const meta = await prisma.$transaction(async (tx) => {
    // Claim the demand first so two concurrent conversions can't both create a project.
    const { count } = await tx.demand.updateMany({
      where: { id: demandId, convertedProjectId: null },
      data: { convertedProjectId: id },
    });
    if (count === 0) throw new ProjectError("Demande déjà convertie.");
    return insertProject(tx, actingUserId, actingUserId, {
      id,
      code,
      name: demand.title,
      description: demand.description,
      manager: demand.sponsor,
      budget: demand.estBudget,
      projectStart: today,
      sourceDemandId: demand.id,
      strategicAxis: demand.strategicAxis,
    });
  });

  return { id, meta };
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

  const id = newProjectId(code);
  const meta = await prisma.$transaction((tx) =>
    insertProject(tx, actingUserId, assignee.id, {
      id,
      code,
      name,
      description: input.description?.trim() ?? "",
      manager: assignee.name || assignee.email,
      budget: Math.max(0, Number(input.budget) || 0),
      projectStart: input.projectStart!,
    }),
  );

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

export interface NewDemandInput {
  title?: string;
  sponsor?: string;
  description?: string;
  estBudget?: number;
  value?: number;
  effort?: number;
  budgetSponsor?: string;
  desiredDate?: string;
  strategicAxis?: string;
  dependsOnProjectId?: string;
}

const score = (v: unknown) => Math.min(5, Math.max(1, Math.round(Number(v)) || 3));
const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/**
 * Submits a demand at the first pipeline stage. Server-side because a member's
 * portfolio save never writes demands. `scope` limits which project it may depend on.
 */
export async function submitDemand(
  prisma: AppPrismaClient,
  input: NewDemandInput,
  scope: string[] | null,
  today: string,
) {
  const title = text(input.title);
  if (!title) throw new ProjectError("Intitulé de la demande requis.");
  const dependsOn = text(input.dependsOnProjectId);
  if (dependsOn && scope && !scope.includes(dependsOn)) throw new ProjectError("Projet lié inaccessible.");

  const id = `dm-${Math.random().toString(36).slice(2, 10)}`;
  const meta = await prisma.$transaction(async (tx) => {
    const portfolio = await tx.portfolio.update({
      where: { id: PORTFOLIO_ID },
      data: { revision: { increment: 1 }, updatedAt: new Date() },
      select: { revision: true, updatedAt: true },
    });
    await tx.demand.create({
      data: {
        id,
        portfolioId: PORTFOLIO_ID,
        title,
        sponsor: text(input.sponsor) || "—",
        description: text(input.description),
        estBudget: Math.max(0, Number(input.estBudget) || 0),
        value: score(input.value),
        effort: score(input.effort),
        stage: "idee",
        createdAt: today,
        budgetSponsor: text(input.budgetSponsor) || null,
        desiredDate: text(input.desiredDate) || null,
        strategicAxis: text(input.strategicAxis) || null,
        dependsOnProjectId: dependsOn || null,
      },
    });
    demandCreatedAtRevision.set(id, portfolio.revision);
    return portfolio;
  });

  return { id, meta };
}
