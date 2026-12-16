import { nextAgentNetworkExposureRevision } from "../../../shared/config-types";
import { normalizeProjectMcpSelections } from '../../../shared/mcpSelection';
// Project management — CRUD, touch, sort
import { join, basename } from '@tauri-apps/api/path';

import type { Project } from '../types';
import { notifyConfigChanged, type ConfigChangeNotification } from './configEvents';
import { isProjectArchived, isSystemPresetProject } from '../types';
import {
    findProjectWithDuplicateDisplayName,
    normalizeProjectDisplayName,
    resolveProjectDisplayName,
} from '../../../shared/projectDisplayName';
import { workspacePathsEqual } from '../../../shared/workspacePath';
import {
    isBrowserDevMode,
    withProjectsLock,
    ensureConfigDir,
    getConfigDir,
    PROJECTS_FILE,
    safeLoadJson,
    safeWriteJson,
} from './configStore';
import {
    mockLoadProjects,
    mockSaveProjects,
    mockAddProject,
} from '@/utils/browserMock';

// ============= Helpers =============

function sortProjectsByLastOpened(projects: Project[]): Project[] {
    normalizeProjectMcpSelections(projects);
    return [...projects].sort((a, b) => {
        const timeA = a.lastOpened ? new Date(a.lastOpened).getTime() : 0;
        const timeB = b.lastOpened ? new Date(b.lastOpened).getTime() : 0;
        return timeB - timeA;
    });
}

function isValidProjectsArray(data: unknown): data is Project[] {
    return Array.isArray(data) && data.every(
        (item) => item && typeof item === 'object' && 'id' in item && 'name' in item && 'path' in item,
    );
}

/**
 * Recoverable directory -> original Project (id/agentId/display metadata)
 * mapping for workspaces removed from the list WITHOUT deleting local data.
 * Re-importing the same folder restores the original identity so existing
 * AgentConfig, employees, sessions and tasks stay attached to the workspace.
 * Managed folder deletion purges matching entries (both here and in Rust
 * `managed_team_cleanup.rs`) so a fresh team never inherits a dead identity.
 */
export const REMOVED_PROJECT_IDENTITIES_FILE = 'removed-project-identities.json';

interface RemovedProjectIdentityEntry {
    path: string;
    project: Project;
}

interface RemovedProjectIdentitiesArchive {
    version: 1;
    entries: RemovedProjectIdentityEntry[];
}

function isValidRemovedIdentityArchive(data: unknown): data is RemovedProjectIdentitiesArchive {
    if (!data || typeof data !== 'object') return false;
    const record = data as { version?: unknown; entries?: unknown };
    if (record.version !== 1 || !Array.isArray(record.entries)) return false;
    return record.entries.every((entry) => {
        if (!entry || typeof entry !== 'object') return false;
        const item = entry as { path?: unknown; project?: unknown };
        const project = item.project as Record<string, unknown> | null | undefined;
        return typeof item.path === 'string'
            && !!project
            && typeof project === 'object'
            && typeof project.id === 'string'
            && project.id.trim().length > 0
            && typeof project.name === 'string'
            && typeof project.path === 'string';
    });
}

async function loadRemovedProjectIdentities(): Promise<RemovedProjectIdentitiesArchive> {
    if (isBrowserDevMode()) return { version: 1, entries: [] };
    try {
        const dir = await getConfigDir();
        const archivePath = await join(dir, REMOVED_PROJECT_IDENTITIES_FILE);
        const archive = await safeLoadJson<RemovedProjectIdentitiesArchive>(archivePath, isValidRemovedIdentityArchive);
        return archive ?? { version: 1, entries: [] };
    } catch (error) {
        console.warn('[configService] Failed to load removed project identities:', error);
        return { version: 1, entries: [] };
    }
}

async function saveRemovedProjectIdentities(archive: RemovedProjectIdentitiesArchive): Promise<void> {
    if (isBrowserDevMode()) return;
    await ensureConfigDir();
    const dir = await getConfigDir();
    const archivePath = await join(dir, REMOVED_PROJECT_IDENTITIES_FILE);
    await safeWriteJson(archivePath, archive);
}

function archiveEntryMatchesProject(
    entry: RemovedProjectIdentityEntry,
    project: Pick<Project, 'id' | 'path' | 'agentId'>,
): boolean {
    const entryAgentId = typeof entry.project.agentId === 'string' ? entry.project.agentId.trim() : '';
    const projectAgentId = typeof project.agentId === 'string' ? project.agentId.trim() : '';
    return entry.project.id === project.id
        || (!!projectAgentId && entryAgentId === projectAgentId)
        || (!!projectAgentId && entry.project.id === projectAgentId)
        || (!!entryAgentId && entryAgentId === project.id)
        || workspacePathsEqual(entry.path, project.path)
        || workspacePathsEqual(entry.project.path, project.path);
}

function archiveEntryMatchesPath(entry: RemovedProjectIdentityEntry, path: string): boolean {
    return workspacePathsEqual(entry.path, path) || workspacePathsEqual(entry.project.path, path);
}

// ============= Existing-path policy =============

/**
 * How `addProject` treats a path that is already registered.
 * - `reuse` (default): return the existing Project and refresh `lastOpened`.
 * - `reject`: create-only. A visible (non-hidden) match throws
 *   `ProjectAlreadyExistsError` and nothing is written. Hidden (soft-deleted)
 *   Projects still count as absent and are revived by the caller.
 */
export type AddProjectExistingPolicy = 'reuse' | 'reject';

export class ProjectAlreadyExistsError extends Error {
    readonly project: Project;
    readonly archived: boolean;

    constructor(project: Project) {
        super(`Workspace already exists: ${project.path}`);
        this.name = 'ProjectAlreadyExistsError';
        this.project = project;
        this.archived = isProjectArchived(project);
    }
}

export class ProjectDisplayNameConflictError extends Error {
    readonly project: Project;
    readonly archived: boolean;

    constructor(project: Project, attemptedName: string) {
        super(`Workspace name already exists: ${attemptedName}`);
        this.name = 'ProjectDisplayNameConflictError';
        this.project = project;
        this.archived = isProjectArchived(project);
    }
}

export function assertUniqueProjectDisplayName(
    projects: readonly Project[],
    candidateName: string,
    excludeProjectId?: string,
): void {
    const conflict = findProjectWithDuplicateDisplayName(projects, candidateName, excludeProjectId);
    if (conflict) {
        throw new ProjectDisplayNameConflictError(conflict, candidateName.trim());
    }
}

function fallbackBasenameFromPath(path: string): string {
    const parts = path.replace(/\\/g, '/').split('/').filter(Boolean);
    return parts[parts.length - 1] || 'Unknown';
}

/**
 * The registered Project that blocks a create-only add of `path`, if any.
 * Single decision table for both the in-lock check in `addProject` and UI
 * pre-checks, so a pre-check can never disagree with the final verdict.
 */
export function findBlockingProject(projects: readonly Project[], path: string): Project | undefined {
    return projects.find((p) => p.hidden !== true && workspacePathsEqual(p.path, path));
}

// ============= CRUD =============

export async function loadProjects(): Promise<Project[]> {
    if (isBrowserDevMode()) {
        console.log('[configService] Browser mode: loading projects from localStorage');
        const projects = mockLoadProjects();
        return sortProjectsByLastOpened(projects);
    }

    try {
        await ensureConfigDir();
        const dir = await getConfigDir();
        const projectsPath = await join(dir, PROJECTS_FILE);

        const projects = await safeLoadJson<Project[]>(projectsPath, isValidProjectsArray);
        if (projects) {
            return sortProjectsByLastOpened(projects);
        }
        console.log('[configService] No valid projects file found, returning empty array');
        return [];
    } catch (error) {
        console.error('[configService] Failed to load projects:', error);
        return [];
    }
}

/** Only catalog facts invalidate the App projection; opening/reordering a workspace
 * must not cause network traffic. IDs and lifecycle come from persisted Projects. */
export function projectCatalogChanged(before: Project[], after: Project[]): boolean {
    const projection = (projects: Project[]) => projects.map(project => ({
        id: project.id, agentId: project.agentId, purpose: project.purpose ?? null, name: project.name, path: project.path, icon: project.icon ?? null,
        hidden: project.hidden === true, internal: project.internal === true,
        archived: isProjectArchived(project), exposureRevision: project.agentNetworkExposureRevision ?? 0,
    })).sort((a, b) => a.id.localeCompare(b.id));
    return JSON.stringify(projection(before)) !== JSON.stringify(projection(after));
}

export async function saveProjects(projects: Project[], options: { notification: ConfigChangeNotification } = { notification: 'immediate' }): Promise<void> {
    normalizeProjectMcpSelections(projects);
    const changed = options.notification === 'immediate' && projectCatalogChanged(await loadProjects(), projects);
    if (isBrowserDevMode()) {
        mockSaveProjects(projects);
        if (changed) notifyConfigChanged('saveProjects');
        return;
    }

    try {
        await ensureConfigDir();
        const dir = await getConfigDir();
        const projectsPath = await join(dir, PROJECTS_FILE);
        await safeWriteJson(projectsPath, projects);
        console.log('[configService] Projects saved successfully');
        if (changed) notifyConfigChanged('saveProjects');
    } catch (error) {
        console.error('[configService] Failed to save projects:', error);
        throw error;
    }
}

export async function addProject(
    path: string,
    options: { notification: ConfigChangeNotification; onExisting?: AddProjectExistingPolicy; displayName?: string } = { notification: 'immediate' },
): Promise<Project> {
    console.log('[configService] addProject called with path:', path);

    if (isBrowserDevMode()) {
        console.log('[configService] Browser mode: using mock addProject');
        const before = mockLoadProjects();
        const blocking = options.onExisting === 'reject' ? findBlockingProject(before, path) : undefined;
        if (blocking) throw new ProjectAlreadyExistsError(blocking);
        const existingHidden = before.find((p) => p.hidden === true && workspacePathsEqual(p.path, path));
        if (options.onExisting === 'reject') {
            const intendedName = options.displayName?.trim() || existingHidden?.displayName?.trim() || existingHidden?.name?.trim() || fallbackBasenameFromPath(path);
            assertUniqueProjectDisplayName(before, intendedName, existingHidden?.id);
        }
        const result = mockAddProject(path);
        if (options.notification === 'immediate' && projectCatalogChanged(before, mockLoadProjects())) notifyConfigChanged('addProject');
        return result;
    }

    return withProjectsLock(async () => {
        const projects = await loadProjects();
        const blocking = options.onExisting === 'reject' ? findBlockingProject(projects, path) : undefined;
        if (blocking) throw new ProjectAlreadyExistsError(blocking);

        // #320: dedup by canonical workspace identity, not raw `===`, so a path
        // arriving in a different separator/case form doesn't create a duplicate
        // project pointing at the same directory.
        const existing = projects.find((p) => workspacePathsEqual(p.path, path));
        if (existing) {
            if (options.onExisting === 'reject') {
                const intendedName = options.displayName?.trim() || resolveProjectDisplayName(existing);
                assertUniqueProjectDisplayName(projects, intendedName, existing.id);
            }
            console.log('[configService] Project already exists, updating lastOpened');
            existing.lastOpened = new Date().toISOString();
            if (existing.name && (existing.name.includes('/') || existing.name.includes('\\'))) {
                const parts = existing.name.replace(/\\/g, '/').split('/').filter(Boolean);
                existing.name = parts[parts.length - 1] || existing.name;
                console.log('[configService] Fixed project name from path to:', existing.name);
            }
            await saveProjects(projects, options);
            return existing;
        }

        let name: string;
        try {
            name = await basename(path);
            if (!name || name.trim().length === 0) {
                throw new Error('Empty basename result');
            }
        } catch (err) {
            console.warn('[configService] basename() failed, using fallback:', err);
            name = fallbackBasenameFromPath(path);
        }

        if (options.onExisting === 'reject') {
            const intendedName = options.displayName?.trim() || name;
            assertUniqueProjectDisplayName(projects, intendedName);
        }

        // Re-importing a folder that was previously removed from the list
        // without deleting local data restores its original Project/Agent
        // identity instead of minting a new UUID that orphans old data.
        const archive = await loadRemovedProjectIdentities();
        let archivedEntry: RemovedProjectIdentityEntry | undefined;
        let archiveRestorable = false;
        for (const entry of archive.entries) {
            if (!archiveEntryMatchesPath(entry, path)) continue;
            const archivedAgentId = typeof entry.project.agentId === 'string' ? entry.project.agentId.trim() : '';
            const idConflict = projects.some((p) =>
                p.id === entry.project.id || (!!archivedAgentId && p.agentId === archivedAgentId));
            if (!idConflict) {
                archivedEntry = entry;
                archiveRestorable = true;
            } else if (archivedEntry === undefined) {
                archivedEntry = entry;
            }
            break;
        }

        let newProject: Project;
        if (archivedEntry && archiveRestorable) {
            const recoverable: Project = { ...archivedEntry.project };
            delete recoverable.hidden;
            delete recoverable.hiddenAt;
            newProject = {
                ...recoverable,
                id: archivedEntry.project.id,
                path,
                lastOpened: new Date().toISOString(),
            };
            if (!newProject.name || !newProject.name.trim()) {
                newProject.name = name;
            }
        } else {
            newProject = {
                id: crypto.randomUUID(),
                name,
                path,
                lastOpened: new Date().toISOString(),
                providerId: null,
                permissionMode: null,
            };
        }

        console.log(
            archivedEntry && archiveRestorable
                ? '[configService] Restoring archived project identity:'
                : '[configService] Creating new project:',
            newProject,
        );
        projects.push(newProject);
        await saveProjects(projects, options);
        if (archivedEntry) {
            const nextEntries = archive.entries.filter((entry) => entry !== archivedEntry);
            await saveRemovedProjectIdentities({ version: 1, entries: nextEntries });
        }
        return newProject;
    });
}

export async function updateProject(project: Project): Promise<void> {
    return withProjectsLock(async () => {
        const projects = await loadProjects();
        const index = projects.findIndex((p) => p.id === project.id);
        if (index >= 0) {
            const prev = projects[index];
            const becomingVisible = prev.hidden === true && project.hidden !== true;
            const prevNorm = normalizeProjectDisplayName(resolveProjectDisplayName(prev));
            const nextDisplayName = resolveProjectDisplayName(project);
            const nextNorm = normalizeProjectDisplayName(nextDisplayName);
            if (project.hidden !== true && project.internal !== true && (becomingVisible || nextNorm !== prevNorm)) {
                assertUniqueProjectDisplayName(projects, nextDisplayName, project.id);
            }
            projects[index] = project;
            await saveProjects(projects);
        }
    });
}

export function applyProjectPatch(project: Project, updates: Partial<Omit<Project, 'id'>>): Project {
    const next: Project = { ...project, ...updates };
    for (const key of Object.keys(updates) as Array<keyof Omit<Project, 'id'>>) {
        if (updates[key] === undefined) {
            delete (next as Partial<Record<keyof Omit<Project, 'id'>, unknown>>)[key];
        }
    }
    return next;
}

export function applyProjectArchiveIntent(
    projects: Project[],
    projectId: string,
    options: {
        archivedAtIso?: string;
        agentEnabledBeforeArchive?: boolean;
    } = {},
): { project: Project; projects: Project[] } | null {
    const index = projects.findIndex((p) => p.id === projectId);
    if (index < 0) return null;

    const project = projects[index];
    const existingArchived = isProjectArchived(project);
    const archivedProject = applyProjectPatch(project, {
        agentNetworkExposureRevision: nextAgentNetworkExposureRevision(project,existingArchived),
        archivedAt: existingArchived
            ? project.archivedAt
            : options.archivedAtIso ?? new Date().toISOString(),
        archivedAgentEnabledBeforeArchive: existingArchived
            ? project.archivedAgentEnabledBeforeArchive ?? options.agentEnabledBeforeArchive ?? false
            : options.agentEnabledBeforeArchive ?? false,
        pinnedAt: undefined,
    });
    const nextProjects = [...projects];
    nextProjects[index] = archivedProject;
    return { project: archivedProject, projects: nextProjects };
}

export function applyProjectUnarchiveIntent(
    projects: Project[],
    projectId: string,
): { project: Project; projects: Project[] } | null {
    const index = projects.findIndex((p) => p.id === projectId);
    if (index < 0) return null;

    const project = applyProjectPatch(projects[index], {
        archivedAt: undefined,
        archivedAgentEnabledBeforeArchive: undefined,
    });
    const nextProjects = [...projects];
    nextProjects[index] = project;
    return { project, projects: nextProjects };
}

export async function patchProject(projectId: string, updates: Partial<Omit<Project, 'id'>>, options: { notification: ConfigChangeNotification } = { notification: 'immediate' }): Promise<Project | null> {
    return withProjectsLock(async () => {
        const projects = await loadProjects();
        const index = projects.findIndex((p) => p.id === projectId);
        if (index >= 0) {
            const prev = projects[index];
            const next = applyProjectPatch(prev, updates);
            const becomingVisible = prev.hidden === true && next.hidden !== true;
            const nameTouched = updates.displayName !== undefined || updates.name !== undefined;
            if (next.hidden !== true && next.internal !== true && (becomingVisible || nameTouched)) {
                const prevNorm = normalizeProjectDisplayName(resolveProjectDisplayName(prev));
                const nextDisplayName = resolveProjectDisplayName(next);
                const nextNorm = normalizeProjectDisplayName(nextDisplayName);
                if (becomingVisible || nextNorm !== prevNorm) {
                    assertUniqueProjectDisplayName(projects, nextDisplayName, projectId);
                }
            }
            projects[index] = next;
            await saveProjects(projects, options);
            return projects[index];
        }
        return null;
    });
}

export async function archiveProject(
    projectId: string,
    options: { archivedAtIso?: string; agentEnabledBeforeArchive?: boolean } = {},
): Promise<Project | null> {
    return withProjectsLock(async () => {
        const projects = await loadProjects();
        const result = applyProjectArchiveIntent(projects, projectId, {
            archivedAtIso: options.archivedAtIso,
            agentEnabledBeforeArchive: options.agentEnabledBeforeArchive,
        });
        if (!result) return null;
        await saveProjects(result.projects);
        return result.project;
    });
}

export async function unarchiveProject(projectId: string): Promise<Project | null> {
    return withProjectsLock(async () => {
        const projects = await loadProjects();
        const result = applyProjectUnarchiveIntent(projects, projectId);
        if (!result) return null;
        await saveProjects(result.projects);
        return result.project;
    });
}

export interface RemoveOrHideProjectResult {
    action: 'removed' | 'hidden';
    project: Project;
    projects: Project[];
}

export function applyProjectRemovalIntent(
    projects: Project[],
    projectId: string,
    hiddenAtIso: string = new Date().toISOString(),
): RemoveOrHideProjectResult | null {
    const index = projects.findIndex((p) => p.id === projectId);
    if (index < 0) return null;

    const project = projects[index];
    if (isSystemPresetProject(project)) {
        const hiddenProject: Project = {
            ...project,
            hidden: true,
            hiddenAt: hiddenAtIso,
        };
        const nextProjects = [...projects];
        nextProjects[index] = hiddenProject;
        return { action: 'hidden', project: hiddenProject, projects: nextProjects };
    }

    return {
        action: 'removed',
        project,
        projects: projects.filter((p) => p.id !== projectId),
    };
}

/**
 * User-facing workspace removal.
 *
 * Ordinary workspaces are removed from projects.json. System preset workspaces
 * are soft-deleted instead, preserving the registry row so startup self-healing
 * can distinguish "user hid this preset" from "registration was corrupted".
 */
export interface RemoveOrHideProjectOptions {
    /**
     * True when local workspace data is intentionally kept (e.g. "remove from
     * list only" for external/managed folders) so re-importing the same path
     * can restore the original Project/Agent identity. Default false purges any
     * archived identity for this project/path (fresh-create semantics).
     */
    preserveIdentity?: boolean;
}

export async function removeOrHideProject(
    projectId: string,
    options: RemoveOrHideProjectOptions = {},
): Promise<RemoveOrHideProjectResult | null> {
    return withProjectsLock(async () => {
        const projects = await loadProjects();
        const result = applyProjectRemovalIntent(projects, projectId);
        if (!result) return null;

        const archive = await loadRemovedProjectIdentities();
        if (result.action === 'removed' && options.preserveIdentity === true) {
            const entries = archive.entries.filter((entry) => !archiveEntryMatchesProject(entry, result.project));
            entries.push({ path: result.project.path, project: result.project });
            const nextArchive: RemovedProjectIdentitiesArchive = { version: 1, entries };
            // Persist the recoverable mapping BEFORE dropping the live row so a
            // crash or projects.json failure can never lose the identity.
            await saveRemovedProjectIdentities(nextArchive);
            try {
                await saveProjects(result.projects);
            } catch (error) {
                try {
                    await saveRemovedProjectIdentities(archive);
                } catch {
                    // Best-effort rollback; original failure wins.
                }
                throw error;
            }
            return result;
        }

        await saveProjects(result.projects);
        if (result.action === 'removed') {
            const entries = archive.entries.filter((entry) => !archiveEntryMatchesProject(entry, result.project));
            if (entries.length !== archive.entries.length) {
                await saveRemovedProjectIdentities({ version: 1, entries });
            }
        }
        return result;
    });
}

export async function touchProject(projectId: string): Promise<Project | null> {
    return withProjectsLock(async () => {
        const projects = await loadProjects();
        const index = projects.findIndex((p) => p.id === projectId);
        if (index < 0) {
            console.warn('[configService] touchProject: project not found:', projectId);
            return null;
        }

        const updatedProject = {
            ...projects[index],
            lastOpened: new Date().toISOString(),
        };
        projects[index] = updatedProject;
        await saveProjects(projects);
        console.log('[configService] Project touched:', projectId);
        return updatedProject;
    });
}
