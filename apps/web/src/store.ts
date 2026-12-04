import { create } from "zustand";
import {
  computeEvmSeries,
  computeMetrics,
  computeSchedule,
  levelResources,
  taskPlannedCost,
  type Dependency,
  type EvmSeriesPoint,
  type ProjectMetrics,
  type Resource,
  type ScheduleResult,
  type Task,
} from "@atelier/scheduling-engine";
import type {
  CustomFieldDef,
  Demand,
  DemandStage,
  GateRecord,
  GovernanceEvent,
  Portfolio,
  Project,
  ProjectDraft,
  RaidItem,
  RaidKind,
  SurveyResponse,
} from "./domain";
import {
  DEMAND_STAGE_LABELS,
  HEALTH_LABELS,
  STATUS_LABELS,
  todayISO,
  type BaselineVersion,
  type ProgressMode,
} from "./domain";
import { prepareAppendedImport } from "./import";
import { applyProgressMode } from "./progress";
import { convertDemandOnServer, createAssignedProject, submitDemandOnServer } from "./users-api";
import {
  AccessRevokedError,
  fetchPortfolio,
  fetchCloudSyncStatus,
  logAudit,
  savePortfolio,
  subscribePortfolioEvents,
  triggerSyncNow,
} from "./sync";
import { isDesktopShell } from "./api-url";

const MAX_BASELINE_VERSIONS = 10;

const EMPTY_PORTFOLIO: Portfolio = {
  name: "Portefeuille",
  appName: "Atelier",
  fiscalYear: new Date().getFullYear(),
  calendar: { workingWeekdays: [1, 2, 3, 4, 5], holidays: [] },
  resources: [],
  projects: [],
  demands: [],
  customFields: [],
  governanceEvents: [],
  surveys: [],
};

const RAID_LABELS: Record<RaidKind, string> = {
  risks: "Risque",
  actions: "Action",
  issues: "Problème",
  decisions: "Décision",
};

const TASK_FIELD_LABELS: Partial<Record<keyof Task, string>> = {
  name: "nom",
  duration: "durée (j)",
  percentComplete: "avancement (%)",
  notes: "notes",
};

/** One-line diff of the fields the grid/inspector actually let users edit. Returns null if nothing tracked changed. */
function summarizeTaskPatch(before: Task, patch: Partial<Task>): string | null {
  const parts: string[] = [];
  for (const key of Object.keys(TASK_FIELD_LABELS) as (keyof typeof TASK_FIELD_LABELS)[]) {
    if (!(key in patch)) continue;
    const oldV = before[key];
    const newV = (patch as Record<string, unknown>)[key];
    if (oldV === newV) continue;
    parts.push(`${TASK_FIELD_LABELS[key]} : ${oldV ?? "—"} → ${newV ?? "—"}`);
  }
  if ("constraint" in patch) {
    const fmt = (c?: Task["constraint"]) => (c ? `${c.type}${c.date ? " " + c.date : ""}` : "ASAP");
    const before_ = fmt(before.constraint);
    const after_ = fmt(patch.constraint);
    if (before_ !== after_) parts.push(`contrainte : ${before_} → ${after_}`);
  }
  return parts.length ? parts.join(", ") : null;
}

/** Autosave status, surfaced so the shell can show a small "syncing…" hint. */
export type SyncStatus =
  | "loading"
  | "saved"
  | "saving"
  | "error"
  | "offline"
  | "syncing"
  | "cloud_pending"
  | "conflict_resolved"
  | "access_revoked";

interface AppState {
  portfolio: Portfolio;
  syncStatus: SyncStatus;
  /** Task selected in the project view. */
  selectedTaskId: string | null;
  /** Collapsed summary task ids. */
  collapsed: Record<string, boolean>;
  selectTask: (id: string | null) => void;
  toggleCollapse: (taskId: string) => void;
  updateTask: (projectId: string, taskId: string, patch: Partial<Task>) => void;
  /** Patch project-level fields (status, health, manager, …). */
  updateProject: (projectId: string, patch: Partial<Pick<Project, "status" | "health" | "manager" | "name" | "description" | "budget" | "projectStart" | "strategicAxis" | "evmStatusDate" | "progressMode">>) => void;
  /** Set EVM status date; undefined clears to dynamic today. */
  setEvmStatusDate: (projectId: string, date: string | undefined) => void;
  /** Set progress mode and recompute leaf % when guided. */
  setProgressMode: (projectId: string, mode: ProgressMode) => void;
  /** Re-apply guided progress (e.g. after timesheets). */
  applyGuidedProgress: (projectId: string) => void;
  /** Snapshot current schedule dates + planned costs into task.baseline fields. */
  captureBaseline: (projectId: string, name?: string) => void;
  /** Restore an archived baseline as the active comparison baseline. */
  activateBaseline: (projectId: string, versionId: string) => void;
  /** Remove an archived baseline version. */
  deleteBaseline: (projectId: string, versionId: string) => void;
  /** Set task.actualCost (from timesheets / manual entry). */
  updateActualCost: (projectId: string, taskId: string, cost: number) => void;
  /** Add a dependency; no-op if it duplicates an existing predecessor→successor link. */
  addDependency: (projectId: string, dep: Dependency) => void;
  removeDependency: (projectId: string, predecessorId: string, successorId: string) => void;
  /** Append an item to one of the project's RAID registers. */
  addRaidItem: (projectId: string, kind: RaidKind, item: RaidItem) => void;
  /** Patch a RAID item by id (e.g. toggle status). */
  updateRaidItem: (projectId: string, kind: RaidKind, id: string, patch: Partial<RaidItem>) => void;
  removeRaidItem: (projectId: string, kind: RaidKind, id: string) => void;
  /** Auto-level over-booked resources by adding SNET constraints (one heuristic pass). */
  applyLeveling: (projectId: string) => void;
  /** Upsert a weekly time entry, then recompute the task's actual cost from all its entries. */
  logTime: (projectId: string, taskId: string, resourceId: string, weekStart: string, days: number) => void;
  /** Create a project from the intake form; returns its generated id. */
  createProject: (draft: ProjectDraft) => string;
  /** Web mode: server-side creation with an assignee; resolves to the new project id. */
  createProjectFor: (draft: ProjectDraft, assigneeId: string) => Promise<string>;
  /** Discard all local edits and restore an empty portfolio. */
  resetPortfolio: () => void;
  /** Remove a project entirely from the portfolio. */
  deleteProject: (projectId: string) => void;
  /** Add a new demand to the intake pipeline. */
  addDemand: (demand: Demand) => void;
  /** Web members: server-side submission; resolves to the new demand id. */
  addDemandAsMember: (demand: Demand) => Promise<string>;
  updateDemand: (id: string, patch: Partial<Demand>) => void;
  /** Update application branding and fiscal year settings. */
  updateAppSettings: (patch: { appName?: string; name?: string; fiscalYear?: number }) => void;
  /** Permanently remove a rejected demand from the pipeline. */
  deleteDemand: (id: string) => void;
  /** Move a demand to a pipeline stage. `gate` is set when advancing through a formal stage-gate (records approver + checklist). */
  moveDemand: (id: string, stage: DemandStage, gate?: { approver: string; comment?: string; criteria: string[] }) => void;
  /** Convert an approved demand into an active project; returns the new project id. */
  convertDemand: (id: string) => string | null;
  /** Web members: server-side conversion; resolves to the new project id. */
  convertDemandAsMember: (id: string) => Promise<string>;
  /** Log a governance ritual (comité, revue) for the participation KPI. */
  addGovernanceEvent: (event: GovernanceEvent) => void;
  /** Log an internal-satisfaction survey response for the NPS KPI. */
  addSurveyResponse: (response: SurveyResponse) => void;
  /** Add a resource to the portfolio pool. */
  addResource: (resource: Resource) => void;
  updateResource: (id: string, patch: Partial<Resource>) => void;
  /** Remove a resource and strip any assignment referencing it from every project's tasks. */
  removeResource: (id: string) => void;
  /** Define a new task-level custom field. */
  addCustomField: (field: CustomFieldDef) => void;
  removeCustomField: (id: string) => void;
  /** Append a new empty leaf task at root level. Returns its id, or null if the project is missing. */
  addTask: (projectId: string) => string | null;
  /** Append a new leaf task as a child of parentTaskId. */
  addSubTask: (projectId: string, parentTaskId: string) => void;
  /** Indent: make the task a child of its previous sibling (that sibling becomes a summary). */
  indentTask: (projectId: string, taskId: string) => void;
  /** Outdent: promote the task to sit right after its former parent, one level up. */
  outdentTask: (projectId: string, taskId: string) => void;
  /** Reorder a task among its siblings (same parent). `newIndex` is 0-based among siblings. */
  reorderTask: (projectId: string, taskId: string, newIndex: number) => void;
  /** Delete a task and its whole subtree, plus any dependency touching them. */
  deleteTask: (projectId: string, taskId: string) => void;
  /** Replace all project tasks (and dependencies) from an imported file. */
  importProjectTasks: (
    projectId: string,
    tasks: Task[],
    dependencies?: Dependency[],
    mode?: "replace" | "append",
  ) => void;
  /** Retry a failed autosave with the current in-memory portfolio. */
  retrySync: () => void;
  /** Session-only (not persisted) history, capped at UNDO_LIMIT entries each way. */
  canUndo: boolean;
  canRedo: boolean;
  undo: () => void;
  redo: () => void;
}

function slugId(code: string): string {
  const base = code.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "") || "projet";
  return `${base}-${Math.random().toString(36).slice(2, 6)}`;
}

/** Promote cadrage → en-cours when start date is reached or any task has progress. */
function maybePromoteToEnCours(project: Project): Project {
  if (project.status !== "cadrage") return project;
  if (project.projectStart <= todayISO()) return { ...project, status: "en-cours" };
  if (project.tasks.some((t) => t.percentComplete > 0)) return { ...project, status: "en-cours" };
  return project;
}

export const useStore = create<AppState>()((set, get) => ({
      portfolio: EMPTY_PORTFOLIO,
      syncStatus: "loading",
      canUndo: false,
      canRedo: false,
      selectedTaskId: null,
      collapsed: {},

  selectTask: (id) => set({ selectedTaskId: id }),

  toggleCollapse: (taskId) =>
    set((s) => ({ collapsed: { ...s.collapsed, [taskId]: !s.collapsed[taskId] } })),

  updateTask: (projectId, taskId, patch) => {
    const before = get().portfolio.projects.find((p) => p.id === projectId)?.tasks.find((t) => t.id === taskId);
    set((s) => ({
      portfolio: {
        ...s.portfolio,
        projects: s.portfolio.projects.map((p) => {
          if (p.id !== projectId) return p;
          let updated: Project = {
            ...p,
            tasks: p.tasks.map((t) => (t.id !== taskId ? t : { ...t, ...patch })),
          };
          const mode = updated.progressMode ?? "manual";
          if (mode === "milestones" && "percentComplete" in patch) {
            const schedule = scheduleOf(updated, s.portfolio);
            updated = { ...updated, tasks: applyProgressMode(updated, schedule, mode) };
          }
          return maybePromoteToEnCours(updated);
        }),
      },
    }));
    if (before) {
      const summary = summarizeTaskPatch(before, patch);
      if (summary) {
        void logAudit({ entityType: "task", entityId: taskId, action: "update", summary: `Tâche « ${before.name} » : ${summary}` });
      }
    }
  },

  updateProject: (projectId, patch) => {
    const before = get().portfolio.projects.find((p) => p.id === projectId);
    if (!before) return;
    set((s) => ({
      portfolio: {
        ...s.portfolio,
        projects: s.portfolio.projects.map((p) => {
          if (p.id !== projectId) return p;
          const updated = { ...p, ...patch };
          // Manual status wins; only auto-promote when status was not explicitly set.
          return "status" in patch ? updated : maybePromoteToEnCours(updated);
        }),
      },
    }));
    const parts: string[] = [];
    if (patch.status && patch.status !== before.status) {
      parts.push(`statut : ${STATUS_LABELS[before.status]} → ${STATUS_LABELS[patch.status]}`);
    }
    if (patch.health && patch.health !== before.health) {
      parts.push(`santé : ${HEALTH_LABELS[before.health]} → ${HEALTH_LABELS[patch.health]}`);
    }
    if (parts.length) {
      void logAudit({
        entityType: "project",
        entityId: projectId,
        action: "update",
        summary: `Projet « ${before.name} » : ${parts.join(", ")}`,
      });
    }
  },

  setEvmStatusDate: (projectId, date) => {
    set((s) => ({
      portfolio: {
        ...s.portfolio,
        projects: s.portfolio.projects.map((p) =>
          p.id !== projectId
            ? p
            : date
              ? { ...p, evmStatusDate: date }
              : (() => {
                  const { evmStatusDate: _drop, ...rest } = p;
                  return rest;
                })(),
        ),
      },
    }));
  },

  setProgressMode: (projectId, mode) => {
    set((s) => {
      const project = s.portfolio.projects.find((p) => p.id === projectId);
      if (!project) return s;
      const schedule = scheduleOf(project, s.portfolio);
      const tasks = applyProgressMode({ ...project, progressMode: mode }, schedule, mode);
      return {
        portfolio: {
          ...s.portfolio,
          projects: s.portfolio.projects.map((p) =>
            p.id !== projectId ? p : { ...p, progressMode: mode, tasks },
          ),
        },
      };
    });
  },

  applyGuidedProgress: (projectId) => {
    set((s) => {
      const project = s.portfolio.projects.find((p) => p.id === projectId);
      if (!project) return s;
      const mode = project.progressMode ?? "manual";
      if (mode === "manual") return s;
      const schedule = scheduleOf(project, s.portfolio);
      const tasks = applyProgressMode(project, schedule, mode);
      return {
        portfolio: {
          ...s.portfolio,
          projects: s.portfolio.projects.map((p) => (p.id !== projectId ? p : { ...p, tasks })),
        },
      };
    });
  },

  captureBaseline: (projectId, name) => {
    set((s) => {
      const project = s.portfolio.projects.find((p) => p.id === projectId);
      if (!project) return s;
      const sched = scheduleOf(project, s.portfolio);
      const rmap = new Map(s.portfolio.resources.map((r) => [r.id, r]));
      const d = new Date();
      const capturedAt = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

      let archives = [...(project.baselines ?? [])];
      // Archive the current active baseline before overwriting.
      if (project.baselineCapturedAt && project.tasks.some((t) => t.baseline)) {
        const snapshotTasks: BaselineVersion["tasks"] = {};
        for (const t of project.tasks) {
          if (t.baseline) snapshotTasks[t.id] = { ...t.baseline };
        }
        const archived: BaselineVersion = {
          id: `bl-${project.baselineCapturedAt}-${Math.random().toString(36).slice(2, 7)}`,
          name: name?.trim() || `Baseline · ${project.baselineCapturedAt}`,
          capturedAt: project.baselineCapturedAt,
          tasks: snapshotTasks,
        };
        archives = [archived, ...archives.filter((b) => b.capturedAt !== project.baselineCapturedAt)].slice(
          0,
          MAX_BASELINE_VERSIONS,
        );
      }

      const tasks = project.tasks.map((t) => {
        const st = sched.tasks.get(t.id);
        if (!st || st.isSummary) return t;
        return {
          ...t,
          baseline: { start: st.startDate, finish: st.finishDate, cost: taskPlannedCost(t, st.duration, rmap) },
        };
      });
      return {
        portfolio: {
          ...s.portfolio,
          projects: s.portfolio.projects.map((p) =>
            p.id !== projectId ? p : { ...p, tasks, baselineCapturedAt: capturedAt, baselines: archives },
          ),
        },
      };
    });
    const project = get().portfolio.projects.find((p) => p.id === projectId);
    if (project) {
      void logAudit({
        entityType: "project",
        entityId: projectId,
        action: "baseline",
        summary: `Baseline capturée : ${project.name}`,
      });
    }
  },

  activateBaseline: (projectId, versionId) => {
    set((s) => {
      const project = s.portfolio.projects.find((p) => p.id === projectId);
      if (!project) return s;
      const version = (project.baselines ?? []).find((b) => b.id === versionId);
      if (!version) return s;

      let archives = [...(project.baselines ?? [])];
      // Push current active into history before switching.
      if (project.baselineCapturedAt && project.tasks.some((t) => t.baseline)) {
        const snapshotTasks: BaselineVersion["tasks"] = {};
        for (const t of project.tasks) {
          if (t.baseline) snapshotTasks[t.id] = { ...t.baseline };
        }
        const archived: BaselineVersion = {
          id: `bl-${project.baselineCapturedAt}-${Math.random().toString(36).slice(2, 7)}`,
          name: `Baseline · ${project.baselineCapturedAt}`,
          capturedAt: project.baselineCapturedAt,
          tasks: snapshotTasks,
        };
        archives = [archived, ...archives.filter((b) => b.id !== versionId)].slice(0, MAX_BASELINE_VERSIONS);
      } else {
        archives = archives.filter((b) => b.id !== versionId);
      }

      const tasks = project.tasks.map((t) => {
        const snap = version.tasks[t.id];
        if (!snap) {
          const { baseline: _b, ...rest } = t;
          return rest as Task;
        }
        return { ...t, baseline: { ...snap } };
      });

      return {
        portfolio: {
          ...s.portfolio,
          projects: s.portfolio.projects.map((p) =>
            p.id !== projectId
              ? p
              : {
                  ...p,
                  tasks,
                  baselineCapturedAt: version.capturedAt,
                  baselines: archives,
                },
          ),
        },
      };
    });
  },

  deleteBaseline: (projectId, versionId) => {
    set((s) => ({
      portfolio: {
        ...s.portfolio,
        projects: s.portfolio.projects.map((p) =>
          p.id !== projectId
            ? p
            : { ...p, baselines: (p.baselines ?? []).filter((b) => b.id !== versionId) },
        ),
      },
    }));
  },

  updateActualCost: (projectId, taskId, cost) => {
    const before = get().portfolio.projects.find((p) => p.id === projectId)?.tasks.find((t) => t.id === taskId);
    set((s) => ({
      portfolio: {
        ...s.portfolio,
        projects: s.portfolio.projects.map((p) =>
          p.id !== projectId
            ? p
            : { ...p, tasks: p.tasks.map((t) => (t.id !== taskId ? t : { ...t, actualCost: cost })) },
        ),
      },
    }));
    if (before && (before.actualCost ?? 0) !== cost) {
      void logAudit({
        entityType: "task",
        entityId: taskId,
        action: "update",
        summary: `Tâche « ${before.name} » : coût réel ${before.actualCost ?? 0} € → ${cost} €`,
      });
    }
  },

  addDependency: (projectId, dep) =>
    set((s) => ({
      portfolio: {
        ...s.portfolio,
        projects: s.portfolio.projects.map((p) => {
          if (p.id !== projectId) return p;
          const exists = p.dependencies.some(
            (d) => d.predecessorId === dep.predecessorId && d.successorId === dep.successorId,
          );
          if (exists || dep.predecessorId === dep.successorId) return p;
          if (wouldCycle(p.dependencies, dep.predecessorId, dep.successorId)) return p;
          return { ...p, dependencies: [...p.dependencies, dep] };
        }),
      },
    })),

  removeDependency: (projectId, predecessorId, successorId) =>
    set((s) => ({
      portfolio: {
        ...s.portfolio,
        projects: s.portfolio.projects.map((p) =>
          p.id !== projectId
            ? p
            : {
                ...p,
                dependencies: p.dependencies.filter(
                  (d) => !(d.predecessorId === predecessorId && d.successorId === successorId),
                ),
              },
        ),
      },
    })),

  addRaidItem: (projectId, kind, item) => {
    set((s) => ({
      portfolio: {
        ...s.portfolio,
        projects: s.portfolio.projects.map((p) =>
          p.id !== projectId ? p : { ...p, [kind]: [...(p[kind] as RaidItem[]), item] },
        ),
      },
    }));
    void logAudit({
      entityType: kind,
      entityId: item.id,
      action: "create",
      summary: `${RAID_LABELS[kind]} ajouté(e) : ${(item as { label: string }).label}`,
    });
  },

  updateRaidItem: (projectId, kind, id, patch) => {
    const beforeProject = get().portfolio.projects.find((p) => p.id === projectId);
    const before = beforeProject ? (beforeProject[kind] as RaidItem[]).find((it) => it.id === id) : undefined;
    set((s) => ({
      portfolio: {
        ...s.portfolio,
        projects: s.portfolio.projects.map((p) =>
          p.id !== projectId
            ? p
            : {
                ...p,
                [kind]: (p[kind] as RaidItem[]).map((it) => (it.id !== id ? it : { ...it, ...patch })),
              },
        ),
      },
    }));
    if (before) {
      const patchRec = patch as Record<string, unknown>;
      const beforeRec = before as unknown as Record<string, unknown>;
      const statusNote =
        "status" in patchRec && patchRec.status !== beforeRec.status
          ? ` (statut : ${beforeRec.status} → ${patchRec.status})`
          : "";
      void logAudit({
        entityType: kind,
        entityId: id,
        action: "update",
        summary: `${RAID_LABELS[kind]} modifié(e) : ${before.label}${statusNote}`,
      });
    }
  },

  removeRaidItem: (projectId, kind, id) => {
    const beforeProject = get().portfolio.projects.find((p) => p.id === projectId);
    const before = beforeProject ? (beforeProject[kind] as RaidItem[]).find((it) => it.id === id) : undefined;
    set((s) => ({
      portfolio: {
        ...s.portfolio,
        projects: s.portfolio.projects.map((p) =>
          p.id !== projectId
            ? p
            : { ...p, [kind]: (p[kind] as RaidItem[]).filter((it) => it.id !== id) },
        ),
      },
    }));
    if (before) {
      void logAudit({
        entityType: kind,
        entityId: id,
        action: "delete",
        summary: `${RAID_LABELS[kind]} supprimé(e) : ${before.label}`,
      });
    }
  },

  logTime: (projectId, taskId, resourceId, weekStart, days) =>
    set((s) => {
      const project = s.portfolio.projects.find((p) => p.id === projectId);
      if (!project) return s;
      const sheets = (project.timesheets ?? []).filter(
        (e) => !(e.taskId === taskId && e.resourceId === resourceId && e.weekStart === weekStart),
      );
      if (days > 0) {
        sheets.push({ id: `ts-${taskId}-${resourceId}-${weekStart}`, taskId, resourceId, weekStart, days });
      }
      // Actual cost of the task = Σ all its logged days × each resource's daily rate.
      const rateOf = (rid: string) => s.portfolio.resources.find((r) => r.id === rid)?.costPerDay ?? 0;
      const taskCost = sheets
        .filter((e) => e.taskId === taskId)
        .reduce((sum, e) => sum + e.days * rateOf(e.resourceId), 0);
      const withSheets: Project = {
        ...project,
        timesheets: sheets,
        tasks: project.tasks.map((t) => (t.id !== taskId ? t : { ...t, actualCost: taskCost })),
      };
      const mode = withSheets.progressMode ?? "manual";
      const tasks =
        mode === "effort"
          ? applyProgressMode(withSheets, scheduleOf(withSheets, s.portfolio), mode)
          : withSheets.tasks;
      return {
        portfolio: {
          ...s.portfolio,
          projects: s.portfolio.projects.map((p) =>
            p.id !== projectId ? p : { ...withSheets, tasks },
          ),
        },
      };
    }),

  applyLeveling: (projectId) => {
    const project = get().portfolio.projects.find((p) => p.id === projectId);
    if (!project) return;
    const sched = scheduleOf(project, get().portfolio);
    const proposals = levelResources(project.tasks, sched, get().portfolio.resources, get().portfolio.calendar, project.projectStart);
    if (proposals.length === 0) return;
    const byId = new Map(proposals.map((p) => [p.taskId, p]));
    set((s) => ({
      portfolio: {
        ...s.portfolio,
        projects: s.portfolio.projects.map((pp) =>
          pp.id !== projectId
            ? pp
            : {
                ...pp,
                tasks: pp.tasks.map((t) => {
                  const p = byId.get(t.id);
                  return p ? { ...t, constraint: { type: "SNET" as const, date: p.notBefore } } : t;
                }),
              },
        ),
      },
    }));
    void logAudit({
      entityType: "project",
      entityId: projectId,
      action: "level",
      summary: `Nivellement appliqué : ${project.name} (${proposals.length} tâche${proposals.length > 1 ? "s" : ""})`,
    });
  },

  createProject: (draft) => {
    const id = slugId(draft.code);
    const project: Project = maybePromoteToEnCours({
      id,
      code: draft.code.trim().toUpperCase() || "NEW",
      name: draft.name.trim() || "Nouveau projet",
      description: draft.description.trim(),
      manager: draft.manager.trim() || "PMO",
      status: "cadrage",
      health: "green",
      budget: draft.budget,
      projectStart: draft.projectStart,
      tasks: [],
      dependencies: [],
      risks: [],
      actions: [],
      issues: [],
      decisions: [],
    });
    set((s) => ({ portfolio: { ...s.portfolio, projects: [...s.portfolio.projects, project] } }));
    void logAudit({ entityType: "project", entityId: id, action: "create", summary: `Projet créé : ${project.name} (${project.code})` });
    return id;
  },

  createProjectFor: async (draft, assigneeId) => {
    const id = await createOnServer(() => createAssignedProject(draft, assigneeId));
    void logAudit({ entityType: "project", entityId: id, action: "create", summary: `Projet créé : ${draft.name} (${draft.code})` });
    return id;
  },

  convertDemandAsMember: async (demandId) => {
    const title = get().portfolio.demands?.find((d) => d.id === demandId)?.title ?? demandId;
    const id = await createOnServer(() => convertDemandOnServer(demandId));
    void logAudit({ entityType: "demand", entityId: demandId, action: "convert", summary: `Demande « ${title} » convertie en projet` });
    return id;
  },

  resetPortfolio: () => {
    set({ portfolio: structuredClone(EMPTY_PORTFOLIO), selectedTaskId: null, collapsed: {} });
    void logAudit({ entityType: "portfolio", entityId: "default", action: "reset", summary: "Portefeuille réinitialisé (vide)" });
  },

  deleteProject: (projectId) => {
    const project = get().portfolio.projects.find((p) => p.id === projectId);
    set((s) => ({
      portfolio: {
        ...s.portfolio,
        projects: s.portfolio.projects.filter((p) => p.id !== projectId),
      },
    }));
    if (project) {
      void logAudit({ entityType: "project", entityId: projectId, action: "delete", summary: `Projet supprimé : ${project.name} (${project.code})` });
    }
  },

  addDemandAsMember: async (demand) => {
    const id = await createOnServer(() => submitDemandOnServer(demand));
    void logAudit({ entityType: "demand", entityId: id, action: "create", summary: `Demande créée : ${demand.title}` });
    return id;
  },

  addDemand: (demand) =>
    set((s) => ({ portfolio: { ...s.portfolio, demands: [...(s.portfolio.demands ?? []), demand] } })),

  updateAppSettings: (patch) =>
    set((s) => ({ portfolio: { ...s.portfolio, ...patch } })),

  updateDemand: (id, patch) =>
    set((s) => ({
      portfolio: {
        ...s.portfolio,
        demands: (s.portfolio.demands ?? []).map((d) => (d.id !== id ? d : { ...d, ...patch })),
      },
    })),

  deleteDemand: (id) => {
    const before = get().portfolio.demands?.find((d) => d.id === id);
    if (!before || before.stage !== "rejetee") return;
    set((s) => ({
      portfolio: {
        ...s.portfolio,
        demands: (s.portfolio.demands ?? []).filter((d) => d.id !== id),
      },
    }));
    void logAudit({
      entityType: "demand",
      entityId: id,
      action: "delete",
      summary: `Demande supprimée : ${before.title}`,
    });
  },

  addGovernanceEvent: (event) => {
    set((s) => ({
      portfolio: { ...s.portfolio, governanceEvents: [...(s.portfolio.governanceEvents ?? []), event] },
    }));
    void logAudit({
      entityType: "governance",
      entityId: event.id,
      action: "create",
      summary: `Rituel enregistré : ${event.label} (${event.attendees}/${event.expected} présents)`,
    });
  },

  addSurveyResponse: (response) => {
    set((s) => ({ portfolio: { ...s.portfolio, surveys: [...(s.portfolio.surveys ?? []), response] } }));
    void logAudit({
      entityType: "survey",
      entityId: response.id,
      action: "create",
      summary: `Réponse baromètre PMO enregistrée (score ${response.score}/10)`,
    });
  },

  addResource: (resource) => {
    set((s) => ({ portfolio: { ...s.portfolio, resources: [...s.portfolio.resources, resource] } }));
    void logAudit({
      entityType: "resource",
      entityId: resource.id,
      action: "create",
      summary: `Ressource ajoutée : ${resource.name}`,
    });
  },

  updateResource: (id, patch) =>
    set((s) => ({
      portfolio: {
        ...s.portfolio,
        resources: s.portfolio.resources.map((r) => (r.id !== id ? r : { ...r, ...patch })),
      },
    })),

  removeResource: (id) => {
    const before = get().portfolio.resources.find((r) => r.id === id);
    set((s) => ({
      portfolio: {
        ...s.portfolio,
        resources: s.portfolio.resources.filter((r) => r.id !== id),
        projects: s.portfolio.projects.map((p) => ({
          ...p,
          tasks: p.tasks.map((t) =>
            t.assignments.some((a) => a.resourceId === id)
              ? { ...t, assignments: t.assignments.filter((a) => a.resourceId !== id) }
              : t,
          ),
        })),
      },
    }));
    if (before) {
      void logAudit({
        entityType: "resource",
        entityId: id,
        action: "delete",
        summary: `Ressource supprimée : ${before.name}`,
      });
    }
  },

  moveDemand: (id, stage, gate) => {
    const before = get().portfolio.demands?.find((d) => d.id === id);
    const gateRecord: GateRecord | undefined = gate
      ? { stage, approver: gate.approver, comment: gate.comment, criteria: gate.criteria, at: todayISO() }
      : undefined;
    set((s) => ({
      portfolio: {
        ...s.portfolio,
        demands: (s.portfolio.demands ?? []).map((d) =>
          d.id !== id
            ? d
            : { ...d, stage, gateHistory: gateRecord ? [...(d.gateHistory ?? []), gateRecord] : d.gateHistory },
        ),
      },
    }));
    if (before) {
      const approverNote = gate ? ` (approuvé par ${gate.approver})` : "";
      void logAudit({
        entityType: "demand",
        entityId: id,
        action: "stage",
        summary: `Demande « ${before.title} » : ${DEMAND_STAGE_LABELS[before.stage]} → ${DEMAND_STAGE_LABELS[stage]}${approverNote}`,
      });
    }
  },

  convertDemand: (id) => {
    const demand = get().portfolio.demands?.find((d) => d.id === id);
    if (!demand || demand.convertedProjectId) return demand?.convertedProjectId ?? null;
    const projectId = slugId(demand.title.slice(0, 8));
    const project: Project = maybePromoteToEnCours({
      id: projectId,
      code: demand.title.slice(0, 3).toUpperCase(),
      name: demand.title,
      description: demand.description,
      manager: demand.sponsor,
      status: "cadrage",
      health: "green",
      budget: demand.estBudget,
      projectStart: todayISO(),
      tasks: [],
      dependencies: [],
      risks: [],
      actions: [],
      issues: [],
      decisions: [],
      sourceDemandId: demand.id,
      ...(demand.strategicAxis ? { strategicAxis: demand.strategicAxis } : {}),
    });
    set((s) => ({
      portfolio: {
        ...s.portfolio,
        projects: [...s.portfolio.projects, project],
        demands: (s.portfolio.demands ?? []).map((d) =>
          d.id !== id ? d : { ...d, stage: "approuvee", convertedProjectId: projectId },
        ),
      },
    }));
    void logAudit({
      entityType: "demand",
      entityId: id,
      action: "convert",
      summary: `Demande « ${demand.title} » convertie en projet ${project.code}`,
    });
    return projectId;
  },

  addCustomField: (field) =>
    set((s) => ({ portfolio: { ...s.portfolio, customFields: [...(s.portfolio.customFields ?? []), field] } })),

  removeCustomField: (id) =>
    set((s) => ({
      portfolio: {
        ...s.portfolio,
        customFields: (s.portfolio.customFields ?? []).filter((f) => f.id !== id),
        // Strip the field's values from every task.
        projects: s.portfolio.projects.map((p) => ({
          ...p,
          tasks: p.tasks.map((t) => {
            if (!t.custom || !(id in t.custom)) return t;
            const { [id]: _drop, ...rest } = t.custom;
            return { ...t, custom: rest };
          }),
        })),
      },
    })),

  addTask: (projectId) => {
    const id = `${projectId}-t-${Math.random().toString(36).slice(2, 6)}`;
    let created = false;
    set((s) => {
      const project = s.portfolio.projects.find((p) => p.id === projectId);
      if (!project) return s;
      created = true;
      const maxOrder = project.tasks.reduce((m, t) => Math.max(m, t.order), -1);
      const newTask: Task = {
        id,
        name: "Nouvelle tâche",
        parentId: null,
        order: maxOrder + 1,
        duration: 1,
        percentComplete: 0,
        assignments: [],
      };
      return {
        selectedTaskId: id,
        portfolio: {
          ...s.portfolio,
          projects: s.portfolio.projects.map((p) =>
            p.id !== projectId ? p : { ...p, tasks: [...p.tasks, newTask] },
          ),
        },
      };
    });
    return created ? id : null;
  },

  addSubTask: (projectId, parentTaskId) =>
    set((s) => {
      const project = s.portfolio.projects.find((p) => p.id === projectId);
      if (!project) return s;
      const siblings = project.tasks.filter((t) => t.parentId === parentTaskId);
      const maxOrder = siblings.reduce((m, t) => Math.max(m, t.order), -1);
      const newTask: Task = {
        id: `${projectId}-t-${Math.random().toString(36).slice(2, 6)}`,
        name: "Nouvelle sous-tâche",
        parentId: parentTaskId,
        order: maxOrder + 1,
        duration: 1,
        percentComplete: 0,
        assignments: [],
      };
      return {
        portfolio: {
          ...s.portfolio,
          projects: s.portfolio.projects.map((p) =>
            p.id !== projectId ? p : { ...p, tasks: [...p.tasks, newTask] },
          ),
        },
      };
    }),

  indentTask: (projectId, taskId) =>
    set((s) => {
      const project = s.portfolio.projects.find((p) => p.id === projectId);
      if (!project) return s;
      const task = project.tasks.find((t) => t.id === taskId);
      if (!task) return s;
      // Previous sibling = the task just above it at the same level.
      const siblings = project.tasks
        .filter((t) => t.parentId === task.parentId)
        .sort((a, b) => a.order - b.order);
      const idx = siblings.findIndex((t) => t.id === taskId);
      if (idx <= 0) return s; // no previous sibling → cannot indent
      const prev = siblings[idx - 1]!;
      const newParentId = prev.id;
      const maxChildOrder = project.tasks
        .filter((t) => t.parentId === newParentId)
        .reduce((m, t) => Math.max(m, t.order), -1);
      return {
        portfolio: {
          ...s.portfolio,
          projects: s.portfolio.projects.map((p) =>
            p.id !== projectId
              ? p
              : {
                  ...p,
                  tasks: p.tasks.map((t) =>
                    t.id !== taskId ? t : { ...t, parentId: newParentId, order: maxChildOrder + 1 },
                  ),
                },
          ),
        },
      };
    }),

  outdentTask: (projectId, taskId) =>
    set((s) => {
      const project = s.portfolio.projects.find((p) => p.id === projectId);
      if (!project) return s;
      const task = project.tasks.find((t) => t.id === taskId);
      if (!task || task.parentId == null) return s; // already at root
      const parent = project.tasks.find((t) => t.id === task.parentId);
      if (!parent) return s;
      const newParentId = parent.parentId;
      // Insert right after the former parent: bump later siblings at the target level.
      const tasks = project.tasks.map((t) => {
        if (t.id === taskId) return { ...t, parentId: newParentId, order: parent.order + 1 };
        if (t.parentId === newParentId && t.order > parent.order) return { ...t, order: t.order + 1 };
        return t;
      });
      return {
        portfolio: {
          ...s.portfolio,
          projects: s.portfolio.projects.map((p) => (p.id !== projectId ? p : { ...p, tasks })),
        },
      };
    }),

  reorderTask: (projectId, taskId, newIndex) => {
    const project = get().portfolio.projects.find((p) => p.id === projectId);
    if (!project) return;
    const task = project.tasks.find((t) => t.id === taskId);
    if (!task) return;
    const siblings = project.tasks
      .filter((t) => t.parentId === task.parentId)
      .sort((a, b) => a.order - b.order);
    const from = siblings.findIndex((t) => t.id === taskId);
    if (from < 0) return;
    const clamped = Math.max(0, Math.min(siblings.length - 1, newIndex));
    if (from === clamped) return;
    const reordered = [...siblings];
    const [moved] = reordered.splice(from, 1);
    reordered.splice(clamped, 0, moved!);
    const orderById = new Map(reordered.map((t, i) => [t.id, i]));
    set((s) => ({
      portfolio: {
        ...s.portfolio,
        projects: s.portfolio.projects.map((p) =>
          p.id !== projectId
            ? p
            : {
                ...p,
                tasks: p.tasks.map((t) =>
                  orderById.has(t.id) ? { ...t, order: orderById.get(t.id)! } : t,
                ),
              },
        ),
      },
    }));
    void logAudit({
      entityType: "task",
      entityId: taskId,
      action: "update",
      summary: `Tâche « ${task.name} » : ordre ${from + 1} → ${clamped + 1}`,
    });
  },

  deleteTask: (projectId, taskId) => {
    const project = get().portfolio.projects.find((p) => p.id === projectId);
    if (!project) return;
    const task = project.tasks.find((t) => t.id === taskId);
    // Collect the task and all its descendants.
    const doomed = new Set<string>([taskId]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const t of project.tasks) {
        if (t.parentId && doomed.has(t.parentId) && !doomed.has(t.id)) {
          doomed.add(t.id);
          grew = true;
        }
      }
    }
    set((s) => ({
      selectedTaskId: doomed.has(s.selectedTaskId ?? "") ? null : s.selectedTaskId,
      portfolio: {
        ...s.portfolio,
        projects: s.portfolio.projects.map((p) =>
          p.id !== projectId
            ? p
            : {
                ...p,
                tasks: p.tasks.filter((t) => !doomed.has(t.id)),
                dependencies: p.dependencies.filter(
                  (d) => !doomed.has(d.predecessorId) && !doomed.has(d.successorId),
                ),
              },
        ),
      },
    }));
    if (task) {
      const extra = doomed.size - 1;
      void logAudit({
        entityType: "task",
        entityId: taskId,
        action: "delete",
        summary: `Tâche supprimée : « ${task.name} »${extra > 0 ? ` (+${extra} sous-tâche${extra > 1 ? "s" : ""})` : ""}`,
      });
    }
  },

  importProjectTasks: (projectId, tasks, dependencies = [], mode = "replace") => {
    const project = get().portfolio.projects.find((p) => p.id === projectId);
    if (!project) return;
    const append = mode === "append";
    const merged = append
      ? prepareAppendedImport(
          project.tasks,
          { tasks, dependencies },
          Math.random().toString(36).slice(2, 7),
        )
      : { tasks, dependencies };
    const nextTasks = append ? [...project.tasks, ...merged.tasks] : merged.tasks;
    const nextDeps = append ? [...project.dependencies, ...merged.dependencies] : merged.dependencies;
    const taskIds = new Set(nextTasks.map((t) => t.id));
    set((s) => ({
      selectedTaskId: s.selectedTaskId && taskIds.has(s.selectedTaskId) ? s.selectedTaskId : null,
      collapsed: append ? s.collapsed : {},
      portfolio: {
        ...s.portfolio,
        projects: s.portfolio.projects.map((p) =>
          p.id !== projectId
            ? p
            : maybePromoteToEnCours({
                ...p,
                tasks: nextTasks,
                dependencies: nextDeps,
                timesheets: (p.timesheets ?? []).filter((e) => taskIds.has(e.taskId)),
              }),
        ),
      },
    }));
    void logAudit({
      entityType: "project",
      entityId: projectId,
      action: "update",
      summary: `Import de ${tasks.length} tâches dans « ${project.name} » (${append ? "ajout" : "remplacement"})`,
    });
  },

  retrySync: () => {
    void persistNow(get().portfolio);
  },

  undo: () => {
    if (undoStack.length === 0) return;
    const prev = undoStack.pop()!;
    redoStack.push(get().portfolio);
    applyingHistory = true;
    set({ portfolio: prev, selectedTaskId: keptSelection(prev, get().selectedTaskId) });
    applyingHistory = false;
    useStore.setState({ canUndo: undoStack.length > 0, canRedo: redoStack.length > 0 });
  },

  redo: () => {
    if (redoStack.length === 0) return;
    const next = redoStack.pop()!;
    undoStack.push(get().portfolio);
    applyingHistory = true;
    set({ portfolio: next, selectedTaskId: keptSelection(next, get().selectedTaskId) });
    applyingHistory = false;
    useStore.setState({ canUndo: undoStack.length > 0, canRedo: redoStack.length > 0 });
  },
}));

/* ------------------------------------------------------------------ */
/* Neon sync: load on startup, autosave (debounced) on every change.  */
/* ------------------------------------------------------------------ */

let hydrated = false;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let savesInFlight = 0;
/** The last save failed: local edits exist only in memory. */
let saveFailed = false;
/** True while writing server-originated state, which must be neither saved back nor undoable. */
let applyingRemote = false;
/** Highest revision known to exist on the server. */
let latestRevision = 0;

/**
 * Session-only undo/redo (lost on reload, by design — this is a "ctrl+z" safety
 * net for edits within a session, not a persisted version history). Kept as
 * plain module arrays rather than in zustand state: only the booleans need to
 * be reactive, not the (potentially large) snapshot payloads themselves.
 */
function keptSelection(portfolio: Portfolio, selectedTaskId: string | null): string | null {
  if (!selectedTaskId) return null;
  return portfolio.projects.some((p) => p.tasks.some((t) => t.id === selectedTaskId)) ? selectedTaskId : null;
}

const UNDO_LIMIT = 50;
let undoStack: Portfolio[] = [];
let redoStack: Portfolio[] = [];
let applyingHistory = false;

async function persistNow(portfolio: Portfolio) {
  useStore.setState({ syncStatus: "saving" });
  savesInFlight++;
  try {
    const revision = await savePortfolio(portfolio);
    saveFailed = false;
    if (revision !== undefined) adoptSavedRevision(revision);
    await refreshCloudSyncStatus();
    useStore.setState({ syncStatus: "saved" });
  } catch (err) {
    saveFailed = true;
    if (err instanceof AccessRevokedError) {
      // Retrying would just 403 again — the stale project never leaves local state on
      // its own. Reload to re-fetch a correctly-scoped portfolio from the server,
      // same recovery as login/logout already use elsewhere in this app.
      useStore.setState({ syncStatus: "access_revoked" });
      setTimeout(() => window.location.reload(), 2500);
      return;
    }
    useStore.setState({ syncStatus: "error" });
  } finally {
    savesInFlight--;
  }
  void refreshIfStale();
}

/**
 * Takes over the revision of our own save so its echo is ignored. A gap means
 * someone else wrote in between: keep the old revision so we refetch.
 */
function adoptSavedRevision(revision: number): void {
  latestRevision = Math.max(latestRevision, revision);
  if (revision !== (useStore.getState().portfolio.revision ?? 0) + 1) return;
  applyingRemote = true;
  useStore.setState((s) => ({ portfolio: { ...s.portfolio, revision } }));
  applyingRemote = false;
}

/** True when replacing local state could lose an edit. */
function hasUnsavedEdits(): boolean {
  return saveTimer !== null || savesInFlight > 0 || saveFailed;
}

async function refreshIfStale(): Promise<void> {
  if (isDesktopShell() || !hydrated || hasUnsavedEdits()) return;
  const before = useStore.getState().portfolio;
  if ((before.revision ?? 0) >= latestRevision) return;
  try {
    const remote = await fetchPortfolio();
    // An edit made during the fetch wins; its save will trigger another check.
    if (remote && !hasUnsavedEdits() && useStore.getState().portfolio === before) applyRemotePortfolio(remote);
  } catch {
    // retried on the next event or save
  }
}

/** Runs a server-side creation without losing local edits, then loads its result. */
async function createOnServer(create: () => Promise<{ id: string }>): Promise<string> {
  // Flush a pending autosave first so the refetch below doesn't drop local edits.
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
    await persistNow(useStore.getState().portfolio);
  }
  if (saveFailed) throw new Error("Des modifications ne sont pas enregistrées : réessayez la synchronisation.");
  const { id } = await create();
  const remote = await fetchPortfolio();
  if (remote) applyRemotePortfolio(remote);
  return id;
}

async function refreshCloudSyncStatus() {
  try {
    const status = await fetchCloudSyncStatus();
    if (!status.desktop) return;
    if (status.conflict) {
      useStore.setState({ syncStatus: "conflict_resolved" });
      return;
    }
    if (status.pending) {
      useStore.setState({ syncStatus: "cloud_pending" });
    }
  } catch {
    // ignore — cloud status is best-effort
  }
}

function scheduleSave(portfolio: Portfolio) {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void persistNow(portfolio);
  }, 800);
}

useStore.subscribe((state, prev) => {
  if (!hydrated || applyingRemote || state.portfolio === prev.portfolio) return;
  if (!applyingHistory) {
    undoStack.push(prev.portfolio);
    if (undoStack.length > UNDO_LIMIT) undoStack.shift();
    redoStack = [];
    useStore.setState({ canUndo: true, canRedo: false });
  }
  scheduleSave(state.portfolio);
});

/** Applies a freshly-fetched remote portfolio, re-running the same cadrage→en-cours fixups as startup hydration. */
function applyRemotePortfolio(remote: Portfolio): void {
  const projects = remote.projects.map(maybePromoteToEnCours);
  const changed = projects.some((p, i) => p !== remote.projects[i]);
  const portfolio = changed ? { ...remote, projects } : remote;
  // Older undo snapshots would revert other people's changes.
  undoStack = [];
  redoStack = [];
  applyingRemote = true;
  useStore.setState({ portfolio, syncStatus: "saved", canUndo: false, canRedo: false });
  applyingRemote = false;
  if (changed) scheduleSave(portfolio);
}

(async () => {
  try {
    const remote = await fetchPortfolio();
    if (remote) {
      applyRemotePortfolio(remote);
      hydrated = true;
    } else {
      await persistNow(useStore.getState().portfolio);
      hydrated = true;
    }
    await refreshCloudSyncStatus();
  } catch {
    useStore.setState({ syncStatus: "offline" });
    hydrated = true;
  }
})();

/**
 * Real-time: when another session persists a change, refetch — but only when
 * it's safe to replace local state outright (see refreshIfStale). An event
 * received while busy is remembered and re-checked after the next save.
 */
if (!isDesktopShell()) {
  subscribePortfolioEvents((revision) => {
    latestRevision = Math.max(latestRevision, revision);
    void refreshIfStale();
  });
}

window.addEventListener("online", () => {
  void triggerSyncNow()
    .then(refreshCloudSyncStatus)
    .catch(() => undefined);
});

setInterval(() => {
  void refreshCloudSyncStatus();
}, 30_000);

/** True if adding predecessor→successor would create a cycle in the dependency graph. */
function wouldCycle(deps: Dependency[], predecessorId: string, successorId: string): boolean {
  // A cycle appears iff the new predecessor is already reachable from the successor.
  const adj = new Map<string, string[]>();
  for (const d of deps) {
    const arr = adj.get(d.predecessorId) ?? [];
    arr.push(d.successorId);
    adj.set(d.predecessorId, arr);
  }
  const stack = [successorId];
  const seen = new Set<string>();
  while (stack.length) {
    const cur = stack.pop()!;
    if (cur === predecessorId) return true;
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const next of adj.get(cur) ?? []) stack.push(next);
  }
  return false;
}

/* Schedule + metrics caches, keyed on project object identity:
   any store update replaces the project object, invalidating its entry. */
const scheduleCache = new WeakMap<Project, ScheduleResult>();
const metricsCache = new WeakMap<Project, ProjectMetrics>();

export function scheduleOf(project: Project, portfolio: Portfolio): ScheduleResult {
  let r = scheduleCache.get(project);
  if (!r) {
    r = computeSchedule({
      tasks: project.tasks,
      dependencies: project.dependencies,
      calendar: portfolio.calendar,
      projectStart: project.projectStart,
    });
    scheduleCache.set(project, r);
  }
  return r;
}

/** Effective EVM status date for a project (explicit or today). */
export function statusDateOf(project: Project): string {
  return project.evmStatusDate ?? todayISO();
}

export function metricsOf(project: Project, portfolio: Portfolio): ProjectMetrics {
  let m = metricsCache.get(project);
  if (!m) {
    m = computeMetrics(project.tasks, scheduleOf(project, portfolio), portfolio.resources, {
      calendar: portfolio.calendar,
      projectStart: project.projectStart,
      statusDate: statusDateOf(project),
    });
    metricsCache.set(project, m);
  }
  return m;
}

/** Weekly PV/EV/AC series for S-curves. */
export function evmSeriesOf(project: Project, portfolio: Portfolio): EvmSeriesPoint[] {
  return computeEvmSeries(project.tasks, scheduleOf(project, portfolio), portfolio.resources, {
    calendar: portfolio.calendar,
    projectStart: project.projectStart,
    statusDate: statusDateOf(project),
    timesheets: project.timesheets,
  });
}
