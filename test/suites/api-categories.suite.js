// test/suites/api-categories.suite.js — src/app/api/categories/*
import { afterAll, afterEach, describe, it, expect, beforeEach, vi } from "vitest";
import mongoose from "mongoose";

const loadRoute = () => import("@/app/api/categories/route");
const loadIdRoute = () => import("@/app/api/categories/[id]/route");

const C = () => globalThis.__models.category;
const T = () => globalThis.__models.transaction;
const B = () => globalThis.__models.budget;
const R = () => globalThis.__models.recurring;

const VALID_ID = "64b64b64b64b64b64b64b64b";
const req = (url, method = "GET", body) =>
  new Request(url, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });

// The rename cascade opens a real Mongo session. With no live connection that
// call buffers for mongoose's full 10s bufferTimeoutMS before failing over to
// the standalone fallback — three tests, 30 seconds of pure waiting. Stubbing
// `startSession` to reject reproduces the standalone deployment exactly (Atlas
// is a replica set; a single-node mongod is not) and makes the suite both fast
// and deterministic. Tests that need a working session override the stub.
const realStartSession = mongoose.startSession.bind(mongoose);
let startSessionImpl = null;

beforeEach(() => {
  vi.clearAllMocks();
  globalThis.__verifySessionImpl = vi.fn(async () => ({ user: { _id: "64b64b64b64b64b64b64b64b" } }));
  startSessionImpl = null;
  vi.spyOn(mongoose, "startSession").mockImplementation(() =>
    startSessionImpl
      ? startSessionImpl()
      : Promise.reject(new Error("Transaction numbers are only allowed on a replica set member"))
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  mongoose.startSession = realStartSession;
});

/** Installs a session stub for one test: pass a fake session, or null for none. */
const withSession = (session) => {
  startSessionImpl = session ? () => Promise.resolve(session) : () => Promise.resolve(null);
};

describe("GET /api/categories", () => {
  it("merges defaults with custom names, deduped per type", async () => {
    C().find.mockResolvedValueOnce([
      { name: "Food", type: "expense" }, // duplicate of a default
      { name: "Crypto", type: "expense" },
      { name: "Consulting", type: "income" },
    ]);
    const { GET } = await loadRoute();

    const res = await GET(req("http://localhost/api/categories"));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.expense).toContain("Food");
    expect(body.expense.filter((n) => n === "Food")).toHaveLength(1);
    expect(body.expense).toContain("Crypto");
    expect(body.income).toContain("Consulting");
    // allCustom keeps the raw docs (with ids) for the management page
    expect(body.allCustom).toHaveLength(3);
  });
});

describe("POST /api/categories", () => {
  const post = async (body) => {
    const { POST } = await loadRoute();
    return POST(req("http://localhost/api/categories", "POST", body));
  };

  it("requires name and type", async () => {
    for (const body of [{}, { name: "X" }, { name: "   ", type: "expense" }]) {
      const res = await post(body);
      expect(res.status).toBe(400);
    }
  });

  it("caps names at 50 chars", async () => {
    const res = await post({ name: "x".repeat(51), type: "expense" });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ message: /50 characters/ });
  });

  it("maps duplicates to 409", async () => {
    C().instanceSave.mockRejectedValueOnce(
      Object.assign(new Error("dup"), { code: 11000 })
    );
    const res = await post({ name: "Food", type: "expense" });
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({
      message: "Category already exists",
    });
  });

  it("creates trimmed categories scoped to the owner", async () => {
    const res = await post({ name: "  Coffee Fund  ", type: "expense" });

    expect(res.status).toBe(201);
    const ctx = C().instanceSave.mock.contexts.at(-1);
    expect(ctx.name).toBe("Coffee Fund");
    expect(ctx.userId).toBe("64b64b64b64b64b64b64b64b");
    expect(ctx.type).toBe("expense");
  });

  it("rejects unknown types instead of leaking a schema error", async () => {
    const res = await post({ name: "Food", type: "snack" });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      message: /type must be/,
    });
  });

  it("rejects RESERVED category names (prototype-pollution vector)", async () => {
    // A category named `constructor` made the report routes read the Object
    // constructor out of their spending map; `__proto__` silently DROPPED the
    // category's spending from a financial report.
    for (const name of [
      "constructor",
      "__proto__",
      "prototype",
      "toString",
      "valueOf",
      "hasOwnProperty",
      "  constructor  ",
    ]) {
      const res = await post({ name, type: "expense" });
      expect(res.status).toBe(400);
      await expect(res.json()).resolves.toMatchObject({ message: /reserved/i });
    }
    expect(C().instanceSave).not.toHaveBeenCalled();
  });

  it("still accepts an ordinary name that merely contains a reserved word", async () => {
    const res = await post({ name: "Constructor Tools", type: "expense" });
    expect(res.status).toBe(201);
  });

  it("400s a literal null body", async () => {
    const { POST } = await loadRoute();
    const res = await POST(
      new Request("http://localhost/api/categories", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "null",
      })
    );
    expect(res.status).toBe(400);
  });

  it("500s (not 400s) on infrastructure failure", async () => {
    C().instanceSave.mockRejectedValueOnce(new Error("db down"));
    const res = await post({ name: "Food", type: "expense" });
    expect(res.status).toBe(500);
  });
});

describe("PUT /api/categories/[id] — rename cascade (M3)", () => {
  const makeCategory = (name) => ({
    _id: VALID_ID,
    name,
    save: vi.fn(async function () {
      return this;
    }),
  });

  it("404s malformed ObjectIds before touching the DB", async () => {
    const { PUT } = await loadIdRoute();
    const res = await PUT(req("http://localhost/x", "PUT", { name: "N" }), {
      params: Promise.resolve({ id: "bad-id" }),
    });
    expect(res.status).toBe(404);
    expect(C().findOne).not.toHaveBeenCalled();
  });

  it("no-ops when the name is unchanged (skips cascades)", async () => {
    C().findOne.mockResolvedValueOnce(makeCategory("Same"));
    const { PUT } = await loadIdRoute();

    const res = await PUT(
      req(`http://localhost/api/categories/${VALID_ID}`, "PUT", { name: "Same" }),
      { params: Promise.resolve({ id: VALID_ID }) }
    );

    expect(res.status).toBe(200);
    expect(T().updateMany).not.toHaveBeenCalled();
    expect(B().updateMany).not.toHaveBeenCalled();
  });

  it("uses a real transaction when the deployment supports one", async () => {
    // The transactional path (Atlas / replica set) was previously only
    // reachable by accident: with no live connection the route always fell
    // through to the standalone fallback.
    const cat = makeCategory("OldName");
    C().findOne.mockResolvedValueOnce(cat);
    const calls = [];
    const session = {
      withTransaction: vi.fn(async (fn) => {
        calls.push("withTransaction");
        await fn();
      }),
      endSession: vi.fn(() => calls.push("endSession")),
    };
    withSession(session);
    C().findById.mockResolvedValueOnce({ ...cat, name: "NewName" });
    const { PUT } = await loadIdRoute();

    const res = await PUT(
      req(`http://localhost/api/categories/${VALID_ID}`, "PUT", { name: "NewName" }),
      { params: Promise.resolve({ id: VALID_ID }) }
    );

    expect(res.status).toBe(200);
    expect(calls).toEqual(["withTransaction", "endSession"]);
    // Every write is scoped to the session, so a mid-cascade failure rolls back.
    expect(T().updateMany).toHaveBeenCalledWith(
      { userId: "64b64b64b64b64b64b64b64b", category: "OldName" },
      { $set: { category: "NewName" } },
      { session }
    );
    expect(B().updateMany).toHaveBeenCalledWith(
      { userId: "64b64b64b64b64b64b64b64b", category: "OldName" },
      { $set: { category: "NewName" } },
      { session }
    );
    expect(await res.json()).toMatchObject({ name: "NewName" });
  });

  it("maps a duplicate-key failure INSIDE the transaction to 409", async () => {
    const cat = makeCategory("OldName");
    C().findOne.mockResolvedValueOnce(cat);
    const session = {
      withTransaction: vi.fn(async () => {
        throw Object.assign(new Error("E11000 duplicate key"), { code: 11000 });
      }),
      endSession: vi.fn(),
    };
    withSession(session);
    const { PUT } = await loadIdRoute();

    const res = await PUT(
      req(`http://localhost/api/categories/${VALID_ID}`, "PUT", { name: "Taken" }),
      { params: Promise.resolve({ id: VALID_ID }) }
    );

    expect(res.status).toBe(409);
    expect(session.endSession).toHaveBeenCalled();
  });

  it("falls back to sequential writes when the transaction is unsupported", async () => {
    const cat = makeCategory("OldName");
    C().findOne.mockResolvedValueOnce(cat);
    withSession({
      withTransaction: vi.fn(async () => {
        throw new Error("Transaction numbers are only allowed on a replica set member");
      }),
      endSession: vi.fn(),
    });
    const { PUT } = await loadIdRoute();

    const res = await PUT(
      req(`http://localhost/api/categories/${VALID_ID}`, "PUT", { name: "NewName" }),
      { params: Promise.resolve({ id: VALID_ID }) }
    );

    expect(res.status).toBe(200);
    // No session on the fallback writes.
    expect(T().updateMany).toHaveBeenCalledWith(
      { userId: "64b64b64b64b64b64b64b64b", category: "OldName" },
      { $set: { category: "NewName" } }
    );
  });

  it("renames the doc AND re-points transactions + budgets old→new", async () => {
    const cat = makeCategory("OldName");
    C().findOne.mockResolvedValueOnce(cat);
    const { PUT } = await loadIdRoute();

    const res = await PUT(
      req(`http://localhost/api/categories/${VALID_ID}`, "PUT", { name: "NewName" }),
      { params: Promise.resolve({ id: VALID_ID }) }
    );

    expect(res.status).toBe(200);
    expect(T().updateMany).toHaveBeenCalledWith(
      { userId: "64b64b64b64b64b64b64b64b", category: "OldName" },
      { $set: { category: "NewName" } }
    );
    expect(B().updateMany).toHaveBeenCalledWith(
      { userId: "64b64b64b64b64b64b64b64b", category: "OldName" },
      { $set: { category: "NewName" } }
    );
    expect(R().updateMany).toHaveBeenCalledWith(
      { userId: "64b64b64b64b64b64b64b64b", category: "OldName" },
      { $set: { category: "NewName" } }
    );
    const json = await res.json();
    expect(json.name).toBe("NewName");
  });

  it("maps duplicate renames to 409 without cascading", async () => {
    const cat = makeCategory("OldName");
    cat.save.mockRejectedValueOnce(Object.assign(new Error("dup"), { code: 11000 }));
    C().findOne.mockResolvedValueOnce(cat);
    const { PUT } = await loadIdRoute();

    const res = await PUT(
      req(`http://localhost/api/categories/${VALID_ID}`, "PUT", { name: "Taken" }),
      { params: Promise.resolve({ id: VALID_ID }) }
    );

    expect(res.status).toBe(409);
    expect(T().updateMany).not.toHaveBeenCalled();
  });

  it("409s when a budget already lives under the target name (typeless-budget collision)", async () => {
    const cat = makeCategory("OldName");
    C().findOne.mockResolvedValueOnce(cat);
    B().findOne.mockResolvedValueOnce({ category: "NewName", month: "2026-08" });
    const { PUT } = await loadIdRoute();

    const res = await PUT(
      req(`http://localhost/api/categories/${VALID_ID}`, "PUT", { name: "NewName" }),
      { params: Promise.resolve({ id: VALID_ID }) }
    );

    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({
      message: /budget with this name/,
    });
    expect(cat.save).not.toHaveBeenCalled();
    expect(T().updateMany).not.toHaveBeenCalled();
    expect(B().updateMany).not.toHaveBeenCalled();
  });

  it("rolls the rename back if the cascade write fails (standalone fallback)", async () => {
    const cat = makeCategory("OldName");
    C().findOne.mockResolvedValueOnce(cat);
    T().updateMany.mockResolvedValueOnce({});
    B().updateMany.mockRejectedValueOnce(new Error("write failed"));
    const { PUT } = await loadIdRoute();

    const res = await PUT(
      req(`http://localhost/api/categories/${VALID_ID}`, "PUT", { name: "NewName" }),
      { params: Promise.resolve({ id: VALID_ID }) }
    );

    // Route surfaces the failure...
    expect(res.status).toBe(500);
    // ...and restored the category doc so nothing references a ghost label.
    expect(cat.save).toHaveBeenCalledTimes(2);
    expect(cat.name).toBe("OldName");
  });

  it("rejects empty or oversized names", async () => {
    const { PUT } = await loadIdRoute();
    for (const name of ["", "   ", null, "x".repeat(51)]) {
      const res = await PUT(
        req(`http://localhost/api/categories/${VALID_ID}`, "PUT", { name }),
        { params: Promise.resolve({ id: VALID_ID }) }
      );
      expect(res.status).toBe(400);
    }
  });

  it("rejects renaming TO a reserved name, before any cascade write", async () => {
    C().findOne.mockResolvedValueOnce(makeCategory("OldName"));
    const { PUT } = await loadIdRoute();
    for (const name of ["constructor", "__proto__", "toString"]) {
      C().findOne.mockResolvedValueOnce(makeCategory("OldName"));
      const res = await PUT(
        req(`http://localhost/api/categories/${VALID_ID}`, "PUT", { name }),
        { params: Promise.resolve({ id: VALID_ID }) }
      );
      expect(res.status).toBe(400);
    }
    expect(T().updateMany).not.toHaveBeenCalled();
    expect(B().updateMany).not.toHaveBeenCalled();
  });

  it("400s a literal null body", async () => {
    const { PUT } = await loadIdRoute();
    const res = await PUT(
      new Request(`http://localhost/api/categories/${VALID_ID}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: "null",
      }),
      { params: Promise.resolve({ id: VALID_ID }) }
    );
    expect(res.status).toBe(400);
  });
});

describe("DELETE /api/categories/[id]", () => {
  it("reassigns transactions to Other and deletes that budget", async () => {
    C().findOneAndDelete.mockResolvedValueOnce({ _id: VALID_ID, name: "Dining" });
    const { DELETE } = await loadIdRoute();

    const res = await DELETE(req(`http://localhost/api/categories/${VALID_ID}`, "DELETE"), {
      params: Promise.resolve({ id: VALID_ID }),
    });

    expect(res.status).toBe(200);
    expect(T().updateMany).toHaveBeenCalledWith(
      { userId: "64b64b64b64b64b64b64b64b", category: "Dining" },
      { $set: { category: "Other" } }
    );
    expect(R().updateMany).toHaveBeenCalledWith(
      { userId: "64b64b64b64b64b64b64b64b", category: "Dining" },
      { $set: { category: "Other" } }
    );
    expect(B().deleteMany).toHaveBeenCalledWith({
      userId: "64b64b64b64b64b64b64b64b",
      category: "Dining",
    });
  });

  it("404s missing/foreign categories without side effects", async () => {
    C().findOneAndDelete.mockResolvedValueOnce(null);
    const { DELETE } = await loadIdRoute();
    const res = await DELETE(req(`http://localhost/api/categories/${VALID_ID}`, "DELETE"), {
      params: Promise.resolve({ id: VALID_ID }),
    });
    expect(res.status).toBe(404);
    expect(T().updateMany).not.toHaveBeenCalled();
    expect(B().deleteMany).not.toHaveBeenCalled();
  });
});
