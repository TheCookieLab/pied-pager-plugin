/**
 * The folders sessions have run in on this computer, so a device can start a new one there (capability
 * `launch`). Each window adds its folder when its session takes its first prompt. A device hears a folder's
 * name and an id made from its path; the path itself never leaves the computer.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import type { AgentKind, WireProject } from "./protocol";
import { withLock } from "./state";

/** A folder is forgotten this long after a session last ran there. */
export const PROJECT_KEEP_MS = 90 * 24 * 60 * 60 * 1000;
/** The most folders remembered; the ones used longest ago go first. */
export const PROJECTS_MAX = 50;
const FILE = "projects.json";

/** A folder as kept on disk. */
export interface StoredProject {
	/** Absolute. Never sent to a device. */
	path: string;
	name: string;
	/** The agents that have run there, the latest first. */
	agents: AgentKind[];
	lastAgent: AgentKind;
	lastUsedAt: string;
}

/** What a device calls a folder: 22 base64url characters of the SHA-256 of its absolute path. */
export function projectId(folder: string): string {
	return createHash("sha256").update(folder).digest("base64url").slice(0, 22);
}

function isAgent(value: unknown): value is AgentKind {
	return value === "omp" || value === "pi";
}

function isStored(value: unknown): value is StoredProject {
	const project = value as Partial<StoredProject> | null;
	return (
		typeof project?.path === "string" &&
		path.isAbsolute(project.path) &&
		typeof project.name === "string" &&
		Array.isArray(project.agents) &&
		project.agents.length > 0 &&
		project.agents.every(isAgent) &&
		isAgent(project.lastAgent) &&
		typeof project.lastUsedAt === "string" &&
		Number.isFinite(Date.parse(project.lastUsedAt))
	);
}

function isFolder(folder: string): boolean {
	try {
		return fs.statSync(folder).isDirectory();
	} catch {
		return false;
	}
}

/** `<home>/projects.json`, shared by every window on the computer. */
export class ProjectStore {
	private readonly file: string;

	constructor(
		private readonly home: string,
		private readonly now: () => number = Date.now,
	) {
		this.file = path.join(home, FILE);
	}

	/** Everything remembered and not yet too old, the latest used first. */
	private read(): StoredProject[] {
		let stored: unknown;
		try {
			stored = (JSON.parse(fs.readFileSync(this.file, "utf8")) as { projects?: unknown }).projects;
		} catch {
			return [];
		}
		if (!Array.isArray(stored)) return [];
		const now = this.now();
		return stored
			.filter(isStored)
			.filter(project => now - Date.parse(project.lastUsedAt) <= PROJECT_KEEP_MS)
			.sort((a, b) => Date.parse(b.lastUsedAt) - Date.parse(a.lastUsedAt));
	}

	private write(projects: readonly StoredProject[]): void {
		const temp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
		// Where the user keeps their work: for this user only.
		fs.writeFileSync(temp, `${JSON.stringify({ projects }, null, 2)}\n`, { mode: 0o600 });
		fs.renameSync(temp, this.file);
	}

	/** A session of `agent` took a prompt in `folder`. Best effort: a full disk never stops a run. */
	record(folder: string, agent: AgentKind): void {
		if (!path.isAbsolute(folder)) return;
		const resolved = path.resolve(folder);
		try {
			withLock(this.home, () => {
				const all = this.read();
				const known = all.find(project => project.path === resolved);
				const entry: StoredProject = {
					path: resolved,
					name: path.basename(resolved) || resolved,
					agents: [agent, ...(known?.agents ?? []).filter(other => other !== agent)],
					lastAgent: agent,
					lastUsedAt: new Date(this.now()).toISOString(),
				};
				this.write([entry, ...all.filter(project => project !== known)].slice(0, PROJECTS_MAX));
			});
		} catch {}
	}

	/** Folders that are still there, the latest used first. */
	list(): StoredProject[] {
		return this.read().filter(project => isFolder(project.path));
	}

	/** The listed folder a device named, or undefined. */
	find(id: string): StoredProject | undefined {
		return this.list().find(project => projectId(project.path) === id);
	}

	/** Forget the folders `query` names: a folder name (any case) or a full path. Returns what was forgotten. */
	forget(query: string): StoredProject[] {
		const needle = query.trim();
		if (!needle) return [];
		try {
			return withLock(this.home, () => {
				const all = this.read();
				const gone = all.filter(project => project.path === needle || project.name.toLowerCase() === needle.toLowerCase());
				if (gone.length > 0) this.write(all.filter(project => !gone.includes(project)));
				return gone;
			});
		} catch {
			return [];
		}
	}
}

/** A folder as a device hears of it: no path. */
export function wireProject(project: StoredProject): WireProject {
	return { projectId: projectId(project.path), name: project.name, agents: project.agents, lastAgent: project.lastAgent, lastUsedAt: project.lastUsedAt };
}
