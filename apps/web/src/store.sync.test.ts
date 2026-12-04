import { afterEach, describe, expect, it, vi } from "vitest";
import type { Portfolio } from "./domain";

const server = vi.hoisted(() => ({
  revision: 1,
  name: "initial",
  saves: 0,
  push: (_revision: number) => {},
}));

vi.mock("./sync", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./sync")>()),
  fetchPortfolio: vi.fn(async () => ({ name: server.name, revision: server.revision, projects: [], resources: [] })),
  savePortfolio: vi.fn(async (p: Portfolio) => {
    server.saves++;
    server.name = p.name;
    return ++server.revision;
  }),
  subscribePortfolioEvents: (cb: (revision: number) => void) => {
    server.push = cb;
    return () => {};
  },
  fetchCloudSyncStatus: vi.fn(async () => ({ desktop: false })),
  logAudit: vi.fn(async () => {}),
}));

afterEach(() => vi.useRealTimers());

describe("real-time sync", () => {
  it("keeps applying remote changes after a local save, without saving them back", async () => {
    vi.useFakeTimers();
    const { useStore } = await import("./store");
    await vi.advanceTimersByTimeAsync(10);

    useStore.setState((s) => ({ portfolio: { ...s.portfolio, name: "local edit" } }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(server.saves).toBe(1);
    expect(useStore.getState().portfolio.revision).toBe(2);
    server.push(2); // our own echo
    await vi.advanceTimersByTimeAsync(10);
    expect(useStore.getState().canUndo).toBe(true);

    server.name = "someone else";
    server.revision = 3;
    server.push(3);
    await vi.advanceTimersByTimeAsync(2000);
    expect(useStore.getState().portfolio.name).toBe("someone else");
    expect(server.saves).toBe(1);
    expect(useStore.getState().canUndo).toBe(false);

    // A write that landed just before ours is picked up after our save.
    server.revision = 7;
    useStore.setState((s) => ({ portfolio: { ...s.portfolio, name: "mine" } }));
    await vi.advanceTimersByTimeAsync(2000);
    expect(useStore.getState().portfolio.revision).toBe(8);
  });
});
