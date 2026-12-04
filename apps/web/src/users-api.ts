import { apiUrl } from "./api-url";
import type { Role } from "./auth";
import type { Demand, ProjectDraft } from "./domain";

export interface WireUser {
  id: string;
  email: string;
  name: string | null;
  role: Role;
  createdAt: string;
  lastLoginAt: string | null;
  lastLoginIp: string | null;
  lastSeenAt: string | null;
  lastSeenIp: string | null;
  lastSeenPath: string | null;
}

async function unwrap<T>(res: Response, fallback: string): Promise<T> {
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? fallback);
  }
  return (await res.json()) as T;
}

export interface ResolvedUser {
  id: string;
  name: string | null;
  email: string;
  role: Role;
}

/** Fuzzy-matches a free-text label (Project.manager, Risk.owner, ...) to an account. Any authenticated user. */
export async function resolveUserByLabel(label: string): Promise<ResolvedUser | null> {
  const res = await fetch(apiUrl(`/api/users/resolve?label=${encodeURIComponent(label)}`));
  if (!res.ok) return null;
  return (await res.json()) as ResolvedUser | null;
}

export async function fetchUsers(): Promise<WireUser[]> {
  return unwrap(await fetch(apiUrl("/api/users")), `GET /api/users a échoué`);
}

export async function createUser(input: { email: string; password: string; name?: string; role?: Role }): Promise<WireUser> {
  return unwrap(
    await fetch(apiUrl("/api/users"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    }),
    "Création impossible.",
  );
}

export async function updateUser(
  id: string,
  input: { name?: string; role?: Role; password?: string },
): Promise<WireUser> {
  return unwrap(
    await fetch(apiUrl(`/api/users/${id}`), {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    }),
    "Modification impossible.",
  );
}

export async function deleteUser(id: string): Promise<void> {
  await unwrap(await fetch(apiUrl(`/api/users/${id}`), { method: "DELETE" }), "Suppression impossible.");
}

export async function fetchProjectAccess(userId: string): Promise<string[]> {
  const data = await unwrap<{ projectIds: string[] }>(
    await fetch(apiUrl(`/api/users/${userId}/project-access`)),
    "Lecture des accès impossible.",
  );
  return data.projectIds;
}

export async function setProjectAccess(userId: string, projectIds: string[]): Promise<void> {
  await unwrap(
    await fetch(apiUrl(`/api/users/${userId}/project-access`), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectIds }),
    }),
    "Mise à jour des accès impossible.",
  );
}

export interface AssignableUser {
  id: string;
  label: string;
}

/** Non-admin accounts plus the current user. Any authenticated user. */
export async function fetchAssignableUsers(): Promise<AssignableUser[]> {
  return unwrap(await fetch(apiUrl("/api/users/assignable")), "Liste des utilisateurs indisponible.");
}

export async function createAssignedProject(draft: ProjectDraft, assigneeId: string): Promise<{ id: string }> {
  return unwrap(
    await fetch(apiUrl("/api/projects"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...draft, assigneeId }),
    }),
    "Création impossible.",
  );
}

/** Converts an approved demand into a project owned by the caller. */
export async function convertDemandOnServer(demandId: string): Promise<{ id: string }> {
  return unwrap(
    await fetch(apiUrl(`/api/demands/${encodeURIComponent(demandId)}/convert`), { method: "POST" }),
    "Conversion impossible.",
  );
}

/** Submits a new demand. The server assigns its id, stage and creation date. */
export async function submitDemandOnServer(demand: Demand): Promise<{ id: string }> {
  return unwrap(
    await fetch(apiUrl("/api/demands"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(demand),
    }),
    "Création impossible.",
  );
}
