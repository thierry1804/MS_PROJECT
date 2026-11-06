import { describe, expect, it, vi } from "vitest";
import type { Project } from "./domain";
import { scrollTopForRow } from "./task-scroll";
import { useStore } from "./store";

vi.mock("./sync", () => ({
  fetchPortfolio: async () => null,
  savePortfolio: async () => {},
  subscribePortfolioEvents: () => () => {},
  fetchCloudSyncStatus: async () => {
    throw new Error("skip");
  },
  logAudit: async () => {},
  triggerSyncNow: async () => {},
  AccessRevokedError: class AccessRevokedError extends Error {},
}));

function projectWith(tasks: Project["tasks"]): Project {
  return {
    id: "p1",
    code: "P",
    name: "Refonte",
    description: "",
    manager: "A",
    status: "en-cours",
    health: "green",
    budget: 0,
    projectStart: "2026-07-01",
    tasks,
    dependencies: [],
    risks: [],
    actions: [],
    issues: [],
    decisions: [],
  };
}

describe("addTask", () => {
  it("appends a root task, returns its id and selects it", () => {
    useStore.setState({
      portfolio: {
        ...useStore.getState().portfolio,
        projects: [
          projectWith([
            {
              id: "t1",
              name: "Existante",
              parentId: null,
              order: 0,
              duration: 3,
              percentComplete: 0,
              assignments: [],
            },
          ]),
        ],
      },
      selectedTaskId: null,
    });

    const id = useStore.getState().addTask("p1");
    const state = useStore.getState();
    const tasks = state.portfolio.projects[0]!.tasks;

    expect(id).toEqual(expect.any(String));
    expect(state.selectedTaskId).toBe(id);
    expect(tasks.map((t) => t.id)).toEqual(["t1", id]);
    expect(tasks[1]).toMatchObject({ name: "Nouvelle tâche", parentId: null, duration: 1 });
  });

  it("returns null when the project does not exist", () => {
    expect(useStore.getState().addTask("missing")).toBeNull();
  });

  it("drops the selection when undo removes the new task", async () => {
    await vi.waitFor(() => {
      useStore.setState({
        portfolio: {
          ...useStore.getState().portfolio,
          projects: [
            projectWith([
              {
                id: "t1",
                name: "Existante",
                parentId: null,
                order: 0,
                duration: 3,
                percentComplete: 0,
                assignments: [],
              },
            ]),
          ],
        },
        selectedTaskId: null,
      });
      useStore.getState().addTask("p1");
      expect(useStore.getState().canUndo).toBe(true);
    });

    useStore.getState().undo();
    const state = useStore.getState();
    expect(state.selectedTaskId).toBeNull();
    expect(state.portfolio.projects[0]!.tasks.map((t) => t.id)).toEqual(["t1"]);
  });
});

describe("scrollTopForRow", () => {
  it("brings a row past the viewport into view", () => {
    const row = 170;
    const rowHeight = 32;
    const viewport = 400;
    const top = scrollTopForRow(row, rowHeight, viewport);
    const rowTop = row * rowHeight;
    const rowBottom = rowTop + rowHeight;
    expect(top).toBeLessThanOrEqual(rowTop);
    expect(top + viewport).toBeGreaterThanOrEqual(rowBottom);
  });
});
