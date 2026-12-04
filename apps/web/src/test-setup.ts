import { vi } from "vitest";

if (typeof window === "undefined") {
  vi.stubGlobal("window", {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
}

if (typeof fetch === "undefined") {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: false,
      status: 404,
      json: async () => null,
    })),
  );
}

// jsdom/node have no EventSource; the store subscribes to server events on import.
globalThis.EventSource ??= class {
  addEventListener() {}
  close() {}
} as unknown as typeof EventSource;
