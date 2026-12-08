// Several projects at once, or all of them: "All projects" is a choice of its own, and ticking a project narrows to
// the projects ticked. An empty list means every project, as in the filters and the export that use it.
import { useId } from 'react';

import type { Project } from '../lib/types';
import './projectPicker.css';

export interface ProjectPickerProps {
  projects: readonly Project[];
  /** The projects chosen; empty means all of them. */
  value: readonly string[];
  onChange: (ids: string[]) => void;
  /** Names the control, such as "Projects" or "Filter timeline by project". */
  label: string;
  /** Shown as a menu that opens (the default), or as an open list of checkboxes. */
  menu?: boolean;
}

/** "All projects", the one project's name, or "3 projects". */
export function projectsSummary(projects: readonly Project[], value: readonly string[]): string {
  if (value.length === 0) return 'All projects';
  if (value.length === 1) return projects.find((p) => p.id === value[0])?.name ?? '1 project';
  return `${value.length} projects`;
}

export function ProjectPicker({ projects, value, onChange, label, menu = true }: ProjectPickerProps) {
  const id = useId();
  const all = value.length === 0;
  const toggle = (pid: string): void => onChange(value.includes(pid) ? value.filter((x) => x !== pid) : [...value, pid]);
  const body = (
    <div className="pp-body" role="group" aria-label={label}>
      <label className="pp-check pp-all">
        <input type="checkbox" checked={all} disabled={all} onChange={() => onChange([])} />
        <span>All projects</span>
      </label>
      {projects.map((p) => (
        <label key={p.id} className="pp-check">
          <input type="checkbox" checked={value.includes(p.id)} onChange={() => toggle(p.id)} aria-label={`${label}: ${p.name}`} />
          <span className="pp-dot" style={{ background: p.color }} aria-hidden="true" />
          <span>
            {p.name}
            {p.archived ? ' (archived)' : ''}
          </span>
        </label>
      ))}
      {projects.length === 0 && <span className="muted">No projects yet</span>}
    </div>
  );
  if (!menu) return body;
  return (
    <details className="pp" id={id} data-testid="project-picker">
      <summary aria-label={`${label}: ${projectsSummary(projects, value)}`}>
        {projectsSummary(projects, value)}
      </summary>
      {body}
    </details>
  );
}
