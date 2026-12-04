import { useEffect, useState } from "react";
import { isDesktopShell } from "../api-url";
import { getCurrentUser } from "../auth";
import { todayISO, type ProjectDraft } from "../domain";
import { fetchAssignableUsers, type AssignableUser } from "../users-api";
import "../styles/modal.css";

interface Props {
  onClose: () => void;
  /** `assigneeId` is set in web mode; desktop has no accounts. Rejects on failure. */
  onCreate: (draft: ProjectDraft, assigneeId?: string) => Promise<void> | void;
}

export function NewProjectModal({ onClose, onCreate }: Props) {
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [manager, setManager] = useState("");
  const [description, setDescription] = useState("");
  const [budget, setBudget] = useState("");
  const [start, setStart] = useState(todayISO());

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const withAccounts = !isDesktopShell() && getCurrentUser().id !== null;
  const me = getCurrentUser().id;
  const [users, setUsers] = useState<AssignableUser[]>([]);
  const [assigneeId, setAssigneeId] = useState(me ?? "");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!withAccounts) return;
    fetchAssignableUsers()
      .then(setUsers)
      .catch((e: Error) => setError(e.message));
  }, [withAccounts]);

  const valid =
    name.trim().length > 0 &&
    code.trim().length > 0 &&
    (!withAccounts || users.some((u) => u.id === assigneeId));

  async function submit() {
    if (!valid || saving) return;
    const draft = {
      code: code.trim(),
      name: name.trim(),
      manager: manager.trim(),
      description: description.trim(),
      budget: Math.max(0, Number(budget) || 0),
      projectStart: start,
    };
    setError(null);
    setSaving(true);
    try {
      await onCreate(draft, withAccounts ? assigneeId : undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Création impossible.");
      setSaving(false);
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" role="dialog" aria-modal="true" aria-label="Nouveau projet" onClick={(e) => e.stopPropagation()}>
        <header className="modal-head">
          <h2>Nouveau projet</h2>
          <button className="modal-close" onClick={onClose} aria-label="Fermer">
            ✕
          </button>
        </header>

        <div className="modal-body">
          <div className="modal-row">
            <label className="modal-field code">
              <span>Code</span>
              <input value={code} onChange={(e) => setCode(e.target.value)} placeholder="PRJ" autoFocus />
            </label>
            <label className="modal-field grow">
              <span>Nom du projet</span>
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Intitulé du projet" />
            </label>
          </div>

          <div className="modal-row">
            {withAccounts ? (
              <label className="modal-field grow">
                <span>Affecter à (chef de projet)</span>
                <select value={assigneeId} onChange={(e) => setAssigneeId(e.target.value)}>
                  {users.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.id === me ? `Moi-même (${u.label})` : u.label}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <label className="modal-field grow">
                <span>Chef de projet</span>
                <input value={manager} onChange={(e) => setManager(e.target.value)} placeholder="Nom du responsable" />
              </label>
            )}
            <label className="modal-field">
              <span>Budget (€)</span>
              <input type="number" min={0} value={budget} onChange={(e) => setBudget(e.target.value)} placeholder="0" />
            </label>
            <label className="modal-field">
              <span>Démarrage</span>
              <input type="date" value={start} onChange={(e) => setStart(e.target.value)} />
            </label>
          </div>

          <label className="modal-field">
            <span>Description</span>
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Objectif et périmètre du projet…"
              rows={3}
            />
          </label>
        </div>

        <footer className="modal-foot">
          <span className="modal-hint" role={error ? "alert" : undefined}>
            {error ??
              (withAccounts && assigneeId !== me && getCurrentUser().role !== "admin"
                ? "Seul l'utilisateur affecté (et les admins) aura accès à ce projet."
                : "Le projet est créé au statut « Cadrage », prêt à recevoir ses tâches.")}
          </span>
          <div className="modal-actions">
            <button className="modal-btn ghost" onClick={onClose}>
              Annuler
            </button>
            <button className="modal-btn primary" onClick={submit} disabled={!valid || saving}>
              Créer le projet
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
