import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { detectOverallocations } from "@atelier/scheduling-engine";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { EvmSCurve } from "../components/EvmSCurve";
import { Gantt, GanttHeader, ROW_H } from "../components/Gantt";
import { TaskGrid } from "../components/TaskGrid";
import { TaskInspector } from "../components/TaskInspector";
import { HealthBadge, StatusSelect } from "../components/badges";
import {
  ChatIcon,
  DocIcon,
  DownloadIcon,
  FlagIcon,
  ImageIcon,
  GapIcon,
  IndentIcon,
  OutdentIcon,
  PlusIcon,
  ScaleIcon,
  SubtaskIcon,
  TrashIcon,
  UploadIcon,
} from "../components/icons";
import { exportGanttPng } from "../export-gantt";
import { downloadImportTemplate, exportProjectCsv } from "../export";
import { parseImportFile } from "../import-file";
import type { Task } from "@atelier/scheduling-engine";
import type { Dependency } from "@atelier/scheduling-engine";
import {
  EUR,
  fmtDate,
  PROGRESS_MODE_LABELS,
  todayISO,
  type Portfolio,
  type ProgressMode,
  type Project,
} from "../domain";
import { buildRange } from "../gantt-utils";
import { evmSeriesOf, metricsOf, scheduleOf, useStore } from "../store";
import { scrollTopForRow } from "../task-scroll";
import { getCurrentUser } from "../auth";
import { isDesktopShell } from "../api-url";
import { resolveUserByLabel } from "../users-api";
import "../styles/project.css";
import "../styles/inspector.css";

const ZOOMS = [
  { label: "Jour", dw: 24 },
  { label: "Semaine", dw: 11 },
  { label: "Mois", dw: 4.5 },
];

function evmClass(val: number): string {
  return val >= 1.0 ? "evm-good" : val >= 0.8 ? "evm-warn" : "evm-bad";
}

export function ProjectView() {
  const { projectId } = useParams();
  const portfolio = useStore((s) => s.portfolio);
  const project = portfolio.projects.find((p) => p.id === projectId);

  if (!project) {
    return (
      <div className="view-header">
        <h1>Projet introuvable</h1>
      </div>
    );
  }

  return <ProjectViewBody project={project} portfolio={portfolio} />;
}

function ProjectViewBody({ project, portfolio }: { project: Project; portfolio: Portfolio }) {
  const collapsed = useStore((s) => s.collapsed);
  const selectedTaskId = useStore((s) => s.selectedTaskId);
  const selectTask = useStore((s) => s.selectTask);
  const toggleCollapse = useStore((s) => s.toggleCollapse);
  const updateTask = useStore((s) => s.updateTask);
  const updateProject = useStore((s) => s.updateProject);
  const updateActualCost = useStore((s) => s.updateActualCost);
  const addDependency = useStore((s) => s.addDependency);
  const removeDependency = useStore((s) => s.removeDependency);
  const captureBaseline = useStore((s) => s.captureBaseline);
  const activateBaseline = useStore((s) => s.activateBaseline);
  const deleteBaseline = useStore((s) => s.deleteBaseline);
  const setEvmStatusDate = useStore((s) => s.setEvmStatusDate);
  const setProgressMode = useStore((s) => s.setProgressMode);
  const applyLeveling = useStore((s) => s.applyLeveling);
  const addTask = useStore((s) => s.addTask);
  const addSubTask = useStore((s) => s.addSubTask);
  const indentTask = useStore((s) => s.indentTask);
  const outdentTask = useStore((s) => s.outdentTask);
  const reorderTask = useStore((s) => s.reorderTask);
  const deleteTask = useStore((s) => s.deleteTask);
  const importProjectTasks = useStore((s) => s.importProjectTasks);
  const [zoom, setZoom] = useState(1);
  const [showVariance, setShowVariance] = useState(false);
  const [hintSeen, setHintSeen] = useState(() => localStorage.getItem("atelier-hint-seen") === "1");
  const [confirmDeleteTask, setConfirmDeleteTask] = useState(false);
  const [confirmImport, setConfirmImport] = useState(false);
  const [pendingImportTasks, setPendingImportTasks] = useState<Task[] | null>(null);
  const [pendingImportDeps, setPendingImportDeps] = useState<Dependency[] | null>(null);
  const [importErrors, setImportErrors] = useState<string | null>(null);
  const [exportingGantt, setExportingGantt] = useState(false);
  const [baselineMenuOpen, setBaselineMenuOpen] = useState(false);
  const [contactError, setContactError] = useState<string | null>(null);
  const [contacting, setContacting] = useState(false);

  const importInputRef = useRef<HTMLInputElement>(null);
  const baselineMenuRef = useRef<HTMLDivElement>(null);
  const ganttBodyRef = useRef<HTMLDivElement>(null);
  const [revealTaskId, setRevealTaskId] = useState<string | null>(null);
  const navigate = useNavigate();

  useEffect(() => {
    if (!baselineMenuOpen) return;
    const onDoc = (e: MouseEvent) => {
      if (!baselineMenuRef.current?.contains(e.target as Node)) setBaselineMenuOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [baselineMenuOpen]);

  const gridBodyRef = useRef<HTMLDivElement>(null);
  const ganttHeadRef = useRef<HTMLDivElement>(null);

  const schedule = scheduleOf(project, portfolio);
  const metrics = metricsOf(project, portfolio);
  const evmSeries = useMemo(() => evmSeriesOf(project, portfolio), [project, portfolio]);

  const tasksById = useMemo(() => new Map(project.tasks.map((t) => [t.id, t])), [project.tasks]);
  const visibleIds = useMemo(() => {
    const hidden = (id: string): boolean => {
      let cur = tasksById.get(id)?.parentId ?? null;
      while (cur) {
        if (collapsed[cur]) return true;
        cur = tasksById.get(cur)?.parentId ?? null;
      }
      return false;
    };
    return schedule.outline.filter((id) => !hidden(id));
  }, [schedule, collapsed, tasksById]);

  useEffect(() => {
    if (!revealTaskId) return;
    const index = visibleIds.indexOf(revealTaskId);
    if (index < 0) return;
    const viewport = ganttBodyRef.current?.clientHeight ?? 0;
    const top = scrollTopForRow(index, ROW_H, viewport);
    if (ganttBodyRef.current) ganttBodyRef.current.scrollTop = top;
    if (gridBodyRef.current) gridBodyRef.current.scrollTop = top;
    setRevealTaskId(null);
  }, [revealTaskId, visibleIds]);

  const range = useMemo(
    () => buildRange(project.projectStart, schedule.projectFinishDate),
    [project.projectStart, schedule.projectFinishDate],
  );

  const dw = ZOOMS[zoom]!.dw;
  const today = todayISO();
  const statusDate = project.evmStatusDate ?? today;
  const selectedTask = selectedTaskId ? tasksById.get(selectedTaskId) ?? null : null;

  const overallocations = useMemo(
    () => detectOverallocations(project.tasks, schedule, portfolio.resources),
    [project.tasks, schedule, portfolio.resources],
  );
  const overloadedResources = useMemo(
    () => new Set(overallocations.map((o) => o.resourceId)).size,
    [overallocations],
  );

  async function contactManager() {
    setContactError(null);
    setContacting(true);
    try {
      const me = getCurrentUser();
      const resolved = await resolveUserByLabel(project.manager);
      const link = `${window.location.origin}${window.location.pathname}#/projets/${project.id}`;
      const prefill = `À propos du projet « ${project.name} » (${project.code}) : ${link}\n\n`;
      // Target the resolved member's thread; if it can't be resolved, it's the
      // viewer themselves, or it's another admin, fall back to "my own thread
      // with the admins" — makes sense for a member, and is a dead end for an
      // admin (no default thread to pick), surfaced as an explicit message.
      const memberId = resolved && resolved.role === "member" && resolved.id !== me.id ? resolved.id : undefined;
      if (!memberId && me.role === "admin") {
        setContactError(
          resolved
            ? `« ${project.manager} » est un compte administrateur, pas un membre — pas de fil dédié.`
            : `Aucun compte ne correspond à « ${project.manager} ».`,
        );
        return;
      }
      navigate("/messages", { state: { memberId, prefill } });
    } finally {
      setContacting(false);
    }
  }

  function onGanttScroll(e: React.UIEvent<HTMLDivElement>) {
    const el = e.currentTarget;
    if (gridBodyRef.current) gridBodyRef.current.scrollTop = el.scrollTop;
    if (ganttHeadRef.current) ganttHeadRef.current.scrollLeft = el.scrollLeft;
  }

  async function onImportFile(file: File) {
    setImportErrors(null);
    const result = await parseImportFile(file, {
      projectId: project.id,
      calendar: portfolio.calendar,
      projectStart: project.projectStart,
    });
    if (result.errors.length > 0) {
      setImportErrors(
        result.errors.map((e) => (e.line > 0 ? `Ligne ${e.line} : ${e.message}` : e.message)).join("\n"),
      );
      return;
    }
    if (project.tasks.length > 0) {
      setPendingImportTasks(result.tasks);
      setPendingImportDeps(result.dependencies);
      setConfirmImport(true);
      return;
    }
    importProjectTasks(project.id, result.tasks, result.dependencies);
  }

  function applyImport(mode: "replace" | "append") {
    if (pendingImportTasks) {
      importProjectTasks(project.id, pendingImportTasks, pendingImportDeps ?? [], mode);
    }
    setPendingImportTasks(null);
    setPendingImportDeps(null);
    setConfirmImport(false);
  }

  return (
    <>
      <div className="view-header project-header">
        <div className="project-title-row">
          <h1>{project.name}</h1>
          <span className="project-code tnum">{project.code}</span>
          <StatusSelect
            status={project.status}
            onChange={(status) => updateProject(project.id, { status })}
          />
          <HealthBadge health={project.health} />
        </div>

        <div className="project-toolbar">
          <div className="tb-cluster" role="group" aria-label="Édition des tâches">
            <button
              type="button"
              className="tb-btn tb-accent"
              onClick={() => {
                const id = addTask(project.id);
                if (id) setRevealTaskId(id);
              }}
              title="Ajouter une tâche racine vide"
            >
              <PlusIcon />
              <span className="tb-label">Tâche</span>
            </button>
            {selectedTaskId && (
              <>
                <button
                  className="tb-btn"
                  onClick={() => addSubTask(project.id, selectedTaskId)}
                  title={`Ajouter une sous-tâche à « ${selectedTask?.name} »`}
                  aria-label="Ajouter une sous-tâche"
                >
                  <SubtaskIcon />
                  <span className="tb-label tier2">Sous-tâche</span>
                </button>
                <div className="tb-seg" role="group" aria-label="Niveau hiérarchique">
                  <button
                    className="tb-icon"
                    onClick={() => outdentTask(project.id, selectedTaskId)}
                    disabled={!selectedTask || selectedTask.parentId == null}
                    title="Hausser d'un niveau (Maj+Tab)"
                    aria-label="Hausser d'un niveau"
                  >
                    <OutdentIcon />
                  </button>
                  <button
                    className="tb-icon"
                    onClick={() => indentTask(project.id, selectedTaskId)}
                    title="Abaisser : sous-tâche de la ligne du dessus (Tab)"
                    aria-label="Abaisser d'un niveau"
                  >
                    <IndentIcon />
                  </button>
                </div>
                <button
                  className="tb-icon tb-danger"
                  onClick={() => setConfirmDeleteTask(true)}
                  title="Supprimer la tâche et son sous-arbre"
                  aria-label="Supprimer la tâche"
                >
                  <TrashIcon />
                </button>
              </>
            )}
          </div>

          <div className="tb-cluster" role="group" aria-label="Analyse">
            <div className="tb-baseline-wrap" ref={baselineMenuRef}>
              <button
                className={`tb-btn${project.baselineCapturedAt ? " on" : ""}`}
                onClick={() => setBaselineMenuOpen((o) => !o)}
                title="Baseline : capturer, historique, activer pour comparaison"
                aria-label="Menu baseline"
                aria-expanded={baselineMenuOpen}
              >
                <FlagIcon />
                <span className="tb-label tier1">
                  {project.baselineCapturedAt
                    ? `Baseline · ${fmtDate(project.baselineCapturedAt)}`
                    : "Baseline"}
                  {(project.baselines?.length ?? 0) > 0 ? ` · ${project.baselines!.length}` : ""}
                </span>
              </button>
              {baselineMenuOpen && (
                <div className="baseline-menu" role="menu">
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      const label = window.prompt(
                        "Nom de la baseline actuelle à archiver (optionnel)",
                        project.baselineCapturedAt
                          ? `Baseline · ${project.baselineCapturedAt}`
                          : "Baseline",
                      );
                      if (label === null) return;
                      captureBaseline(project.id, label.trim() || undefined);
                      setBaselineMenuOpen(false);
                    }}
                  >
                    Capturer le planning actuel
                  </button>
                  {(project.baselines?.length ?? 0) > 0 && (
                    <>
                      <div className="baseline-menu-sep" />
                      <div className="baseline-menu-label">Historique</div>
                      {project.baselines!.map((b) => (
                        <div key={b.id} className="baseline-menu-row">
                          <button
                            type="button"
                            role="menuitem"
                            className="baseline-menu-activate"
                            title="Activer pour comparaison Gantt / écarts"
                            onClick={() => {
                              activateBaseline(project.id, b.id);
                              setBaselineMenuOpen(false);
                            }}
                          >
                            {b.name}
                            <span className="baseline-menu-date">{fmtDate(b.capturedAt)}</span>
                          </button>
                          <button
                            type="button"
                            className="baseline-menu-del"
                            title="Supprimer cette archive"
                            aria-label={`Supprimer ${b.name}`}
                            onClick={() => deleteBaseline(project.id, b.id)}
                          >
                            ×
                          </button>
                        </div>
                      ))}
                    </>
                  )}
                </div>
              )}
            </div>
            <button
              className={`tb-btn${showVariance ? " on" : ""}`}
              onClick={() => setShowVariance((v) => !v)}
              title="Colonnes d'écart planning/coût et baseline sur le Gantt"
              aria-pressed={showVariance}
              aria-label="Afficher les écarts"
            >
              <GapIcon />
              <span className="tb-label tier1">Écarts</span>
            </button>
            <button
              className={`tb-btn${overloadedResources > 0 ? " tb-warn" : ""}`}
              onClick={() => applyLeveling(project.id)}
              disabled={overloadedResources === 0}
              title="Niveler : décale les tâches pour résorber les surcharges de ressources"
              aria-label="Niveler les ressources"
            >
              <ScaleIcon />
              <span className="tb-label tier1">Niveler{overloadedResources > 0 ? ` · ${overloadedResources}` : ""}</span>
            </button>
          </div>

          <div className="tb-cluster" role="group" aria-label="Sortie">
            <input
              ref={importInputRef}
              type="file"
              accept=".csv,.xlsx"
              hidden
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (file) void onImportFile(file);
              }}
            />
            <button
              className="tb-btn"
              onClick={() => importInputRef.current?.click()}
              title="Importer des tâches depuis CSV ou Excel"
              aria-label="Importer CSV ou Excel"
            >
              <UploadIcon />
              <span className="tb-label tier1">Import</span>
            </button>
            <button
              className="tb-btn"
              onClick={downloadImportTemplate}
              title="Télécharger un modèle CSV pour l'import de tâches"
              aria-label="Télécharger le modèle d'import"
            >
              <DocIcon />
              <span className="tb-label tier1">Modèle</span>
            </button>
            <button
              className="tb-btn"
              onClick={() => exportProjectCsv(project, schedule, portfolio.resources)}
              title="Exporter les tâches en CSV"
              aria-label="Exporter en CSV"
            >
              <DownloadIcon />
              <span className="tb-label tier1">Export CSV</span>
            </button>
            <button
              className="tb-btn"
              disabled={exportingGantt}
              onClick={() => {
                setExportingGantt(true);
                void exportGanttPng({
                  project,
                  schedule,
                  resources: portfolio.resources,
                  calendar: portfolio.calendar,
                  range,
                  dayWidth: dw,
                  showVariance,
                  todayISO: today,
                })
                  .catch(() => {
                    setImportErrors("L'export image du Gantt a échoué. Réessayez ou réduisez le zoom.");
                  })
                  .finally(() => setExportingGantt(false));
              }}
              title="Exporter le Gantt complet en image PNG (toutes les tâches, timeline entière, zoom min. 14 px/jour)"
              aria-label="Exporter le Gantt en image"
            >
              <ImageIcon />
              <span className="tb-label tier1">{exportingGantt ? "Export…" : "Export PNG"}</span>
            </button>
            <Link
              className="tb-btn"
              to={`/projets/${project.id}/rapport`}
              title="Rapport flash pour comité"
              aria-label="Rapport flash"
            >
              <DocIcon />
              <span className="tb-label tier1">Rapport</span>
            </Link>
          </div>

          {!isDesktopShell() && (
            <div className="tb-cluster" role="group" aria-label="Communication">
              <button
                className="tb-btn"
                disabled={contacting}
                onClick={() => void contactManager()}
                title={`Démarrer une discussion avec ${project.manager}, en partageant le lien de ce projet`}
                aria-label="Contacter le responsable"
              >
                <ChatIcon />
                <span className="tb-label tier1">{contacting ? "…" : "Contacter le responsable"}</span>
              </button>
            </div>
          )}

          <div className="zoom-switch" role="group" aria-label="Échelle de temps">
            {ZOOMS.map((z, i) => (
              <button
                key={z.label}
                className={i === zoom ? "active" : ""}
                onClick={() => setZoom(i)}
              >
                {z.label}
              </button>
            ))}
          </div>
        </div>

        <div className="project-meta tnum">
          <span className="pm-owner">{project.manager}</span>
          {project.sourceDemandId && (
            <>
              <span className="pm-dot" />
              <Link className="pm-demand-link" to="/demandes" title="Voir le pipeline de demandes">
                Issu d’une demande
              </Link>
            </>
          )}
          <span className="pm-dot" />
          <span>
            {fmtDate(project.projectStart, true)} <span className="pm-arrow">→</span>{" "}
            {fmtDate(schedule.projectFinishDate, true)}
          </span>
          <span className="pm-dot" />
          <span>
            Budget {EUR.format(project.budget)}{" "}
            <span className="pm-sub">· plan {EUR.format(metrics.plannedCost)}</span>
          </span>
          <span className="pm-dot" />
          <span>{Math.round(metrics.percentComplete)} % réalisé</span>
          {metrics.landingDate && (
            <>
              <span className="pm-dot" />
              <span
                className={metrics.landingDate > schedule.projectFinishDate ? "landing-late" : undefined}
                title={`Projection linéaire au ${fmtDate(statusDate, true)} (${Math.round(metrics.percentComplete)} % réalisé)`}
              >
                Atterrissage {fmtDate(metrics.landingDate, true)}
                {(() => {
                  const slip = Math.round(
                    (Date.parse(`${metrics.landingDate}T00:00:00Z`) -
                      Date.parse(`${schedule.projectFinishDate}T00:00:00Z`)) /
                      86_400_000,
                  );
                  if (slip === 0) return null;
                  return slip > 0 ? ` · +${slip} j vs plan` : ` · ${slip} j vs plan`;
                })()}
              </span>
            </>
          )}
          <span className="pm-dot" />
          <label className="pm-progress-mode">
            Avancement
            <select
              value={project.progressMode ?? "manual"}
              onChange={(e) => setProgressMode(project.id, e.target.value as ProgressMode)}
              aria-label="Mode d’avancement"
            >
              {(Object.keys(PROGRESS_MODE_LABELS) as ProgressMode[]).map((m) => (
                <option key={m} value={m}>
                  {PROGRESS_MODE_LABELS[m]}
                </option>
              ))}
            </select>
          </label>
          {metrics.criticalCount > 0 && (
            <span className="crit-count">
              {metrics.criticalCount} tâche{metrics.criticalCount > 1 ? "s" : ""} critique
              {metrics.criticalCount > 1 ? "s" : ""}
            </span>
          )}
          {overloadedResources > 0 && (
            <span className="overload-count">
              {overloadedResources} ressource{overloadedResources > 1 ? "s" : ""} en surcharge
            </span>
          )}
        </div>
      </div>

      <div className="evm-strip tnum">
        <div className="evm-status-date" title="Date à laquelle le PV (et donc SPI/SV) est mesuré">
          <span className="evm-label">Date de statut</span>
          <div className="evm-status-date-row">
            <input
              type="date"
              className="evm-date-input"
              value={statusDate}
              onChange={(e) => {
                const v = e.target.value;
                setEvmStatusDate(project.id, v || undefined);
              }}
              aria-label="Date de statut EVM"
            />
            {project.evmStatusDate && project.evmStatusDate !== today && (
              <button
                type="button"
                className="evm-today-btn"
                onClick={() => setEvmStatusDate(project.id, undefined)}
                title="Revenir à aujourd’hui (dynamique)"
              >
                Aujourd’hui
              </button>
            )}
          </div>
        </div>
        <div className="evm-sep" />
        <div className="evm-chip" title="Budget At Completion : budget total approuvé pour l'ensemble du projet, tel que planifié à l'origine.">
          <span className="evm-label">BAC</span>
          <span className="evm-value">{EUR.format(metrics.bac)}</span>
        </div>
        <div
          className="evm-chip"
          title={`Planned Value : coût du travail qui devrait être fait au ${fmtDate(statusDate, true)}, selon le planning.`}
        >
          <span className="evm-label">VP (PV)</span>
          <span className="evm-value">{EUR.format(metrics.pv)}</span>
        </div>
        <div
          className="evm-chip"
          title={`Earned Value : valeur budgétée du travail réellement accompli au ${fmtDate(statusDate, true)}.`}
        >
          <span className="evm-label">VA (EV)</span>
          <span className="evm-value">{EUR.format(metrics.earnedValue)}</span>
        </div>
        <div
          className="evm-chip"
          title={`Actual Cost : coût réellement dépensé au ${fmtDate(statusDate, true)} (feuilles de temps et coûts saisis).`}
        >
          <span className="evm-label">CR (AC)</span>
          <span className="evm-value">{EUR.format(metrics.ac)}</span>
        </div>
        <div className="evm-sep" />
        <div
          className="evm-chip"
          title="Indice de performance délais = VA ÷ VP. Égal à 1 : conforme au planning. En dessous de 1 : le projet avance plus lentement que prévu."
        >
          <span className="evm-label">IDP (SPI)</span>
          <span className={`evm-value ${evmClass(metrics.spi)}`}>{metrics.spi.toFixed(2)}</span>
        </div>
        <div
          className="evm-chip"
          title="Écart délais = VA − VP. Négatif = retard par rapport au plan à la date de statut."
        >
          <span className="evm-label">SV</span>
          <span className={`evm-value ${metrics.sv >= 0 ? "evm-good" : "evm-bad"}`}>{EUR.format(metrics.sv)}</span>
        </div>
        <div
          className="evm-chip"
          title="Indice de performance coûts = VA ÷ CR. Égal à 1 : dans le budget. En dessous de 1 : le travail coûte plus cher que prévu."
        >
          <span className="evm-label">ICP (CPI)</span>
          <span className={`evm-value ${evmClass(metrics.cpi)}`}>{metrics.cpi.toFixed(2)}</span>
        </div>
        <div
          className="evm-chip"
          title="Écart coûts = VA − CR. Négatif = dépassement de coût."
        >
          <span className="evm-label">CV</span>
          <span className={`evm-value ${metrics.cv >= 0 ? "evm-good" : "evm-bad"}`}>{EUR.format(metrics.cv)}</span>
        </div>
        <div className="evm-sep" />
        <div
          className="evm-chip"
          title="Estimate At Completion = BAC ÷ ICP. Coût total désormais prévu à la fin du projet, compte tenu de la performance actuelle."
        >
          <span className="evm-label">EAC</span>
          <span className="evm-value">{EUR.format(metrics.eac)}</span>
        </div>
        <div
          className="evm-chip"
          title="Estimate To Complete = EAC − CR. Montant qu'il reste à dépenser pour terminer le projet."
        >
          <span className="evm-label">ETC</span>
          <span className={`evm-value ${metrics.etc < 0 ? "evm-good" : ""}`}>{EUR.format(metrics.etc)}</span>
        </div>
      </div>

      <EvmSCurve series={evmSeries} statusDate={statusDate} />

      <div className="project-split">
        <div className="grid-pane">
          <div className="grid-head tnum">
            <span style={{ width: 28 }} className="h" aria-hidden />
            <span style={{ width: 44 }} className="h num">
              N°
            </span>
            <span className="h grow">Tâche</span>
            <span style={{ width: 52 }} className="h num">
              Durée
            </span>
            <span style={{ width: 62 }} className="h num">
              Début
            </span>
            <span style={{ width: 62 }} className="h num">
              Fin
            </span>
            <span style={{ width: 56 }} className="h num">
              %
            </span>
            {showVariance && (
              <>
                <span style={{ width: 52 }} className="h num">Δdébut</span>
                <span style={{ width: 52 }} className="h num">Δfin</span>
                <span style={{ width: 58 }} className="h num">CV%</span>
              </>
            )}
          </div>
          <div className="grid-body" ref={gridBodyRef}>
            <TaskGrid
              project={project}
              schedule={schedule}
              calendar={portfolio.calendar}
              visibleIds={visibleIds}
              collapsed={collapsed}
              selectedTaskId={selectedTaskId}
              requestEditId={revealTaskId}
              onToggle={toggleCollapse}
              onSelect={selectTask}
              onUpdate={(taskId, patch) => updateTask(project.id, taskId, patch)}
              onReorder={(taskId, newIndex) => reorderTask(project.id, taskId, newIndex)}
              showVariance={showVariance}
              resources={portfolio.resources}
            />
            <div style={{ height: 16 }} />
          </div>
        </div>

        <div className="gantt-pane">
          <div className="gantt-head" ref={ganttHeadRef}>
            <GanttHeader range={range} dayWidth={dw} />
          </div>
          <div className="gantt-body" ref={ganttBodyRef} onScroll={onGanttScroll}>
            <Gantt
              project={project}
              schedule={schedule}
              visibleIds={visibleIds}
              range={range}
              dayWidth={dw}
              calendar={portfolio.calendar}
              resources={portfolio.resources}
              selectedTaskId={selectedTaskId}
              onSelect={selectTask}
              todayISO={today}
              showBaseline={showVariance}
              onUpdate={(taskId, patch) => updateTask(project.id, taskId, patch)}
            />
            <div style={{ height: 16, width: range.days * dw }} />
          </div>
        </div>

        {selectedTask && (
          <TaskInspector
            project={project}
            schedule={schedule}
            calendar={portfolio.calendar}
            task={selectedTask}
            resources={portfolio.resources}
            customFields={portfolio.customFields ?? []}
            onClose={() => selectTask(null)}
            onUpdate={(taskId, patch) => updateTask(project.id, taskId, patch)}
            onUpdateActualCost={(taskId, cost) => updateActualCost(project.id, taskId, cost)}
            onAddDependency={(predId, type, lag) =>
              addDependency(project.id, { predecessorId: predId, successorId: selectedTask.id, type, lag })
            }
            onRemoveDependency={(predId) => removeDependency(project.id, predId, selectedTask.id)}
            onSelect={selectTask}
            onReorder={(taskId, newIndex) => reorderTask(project.id, taskId, newIndex)}
          />
        )}
      </div>

      {confirmImport && pendingImportTasks && (
        <ConfirmDialog
          title="Importer dans un projet existant"
          message={`Ce projet contient ${project.tasks.length} tâche${project.tasks.length > 1 ? "s" : ""}. Ajouter les ${pendingImportTasks.length} tâche${pendingImportTasks.length > 1 ? "s" : ""} importée${pendingImportTasks.length > 1 ? "s" : ""} à la suite, ou tout remplacer ? Le remplacement supprime les tâches existantes, leurs dépendances et leurs feuilles de temps.`}
          confirmLabel="Ajouter à la suite"
          secondaryLabel="Remplacer tout"
          onSecondary={() => applyImport("replace")}
          onCancel={() => {
            setConfirmImport(false);
            setPendingImportTasks(null);
            setPendingImportDeps(null);
          }}
          onConfirm={() => applyImport("append")}
        />
      )}

      {confirmDeleteTask && selectedTaskId && (
        <ConfirmDialog
          title="Supprimer cette tâche ?"
          message={`« ${selectedTask?.name} » et toutes ses sous-tâches seront supprimées, ainsi que leurs dépendances.`}
          confirmLabel="Supprimer"
          danger
          onCancel={() => setConfirmDeleteTask(false)}
          onConfirm={() => {
            deleteTask(project.id, selectedTaskId);
            setConfirmDeleteTask(false);
          }}
        />
      )}

      {contactError && (
        <div className="project-import-error" role="alert">
          <pre>{contactError}</pre>
          <button className="hint-close" onClick={() => setContactError(null)} aria-label="Fermer">
            ✕
          </button>
        </div>
      )}

      {importErrors && (
        <div className="project-import-error" role="alert">
          <pre>{importErrors}</pre>
          <button
            className="hint-close"
            onClick={() => setImportErrors(null)}
            aria-label="Fermer"
          >
            ✕
          </button>
        </div>
      )}

      {!hintSeen && (
        <div className="project-hint">
          <span>
            Double-clic sur nom, durée ou % pour éditer : le planning recalcule aussitôt. Rouge = chemin
            critique.
          </span>
          <button
            className="hint-close"
            onClick={() => {
              localStorage.setItem("atelier-hint-seen", "1");
              setHintSeen(true);
            }}
            aria-label="Fermer le conseil"
          >
            ✕
          </button>
        </div>
      )}
    </>
  );
}
