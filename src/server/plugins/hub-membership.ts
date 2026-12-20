import { readFileSync } from 'node:fs';
import { join } from 'node:path';

interface Owner { teamSlug?: string; teamId?: string; visibility?: string }
interface Team { slug: string; id: string }

function read<T>(dir: string, file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(join(dir, 'hub', file), 'utf8')) as T;
  } catch {
    return undefined;
  }
}

// The account file contains the last confirmed membership, never bearer tokens.
// An install receipt alone is not a grant. This applies to global skills only.
export function activeHubTeams(dir: string): Team[] {
  const account = read<{ state: string; teams?: Team[] }>(dir, 'account.json');
  return account?.state === 'signedIn' && Array.isArray(account.teams)
    ? account.teams.filter(team => typeof team?.slug === 'string' && team.slug.length > 0)
    : [];
}

export function hubMembership(dir: string) {
  const teams = activeHubTeams(dir);
  const installed = read<{ installed?: Record<string, Owner> }>(dir, 'skills.json')?.installed ?? {};
  return {
    key: JSON.stringify([teams.map(t => [t.id, t.slug]), installed]),
    resolve(folder: string, meta: Owner) {
      const receipt = Object.hasOwn(installed, folder) ? installed[folder] : undefined;
      if (receipt?.visibility === 'public' || (meta.visibility === 'public' && !receipt?.teamSlug && !receipt?.teamId && receipt?.visibility !== 'team')) {
        return { allowed: true, visibility: 'public' as const };
      }
      if (!receipt && !meta.teamSlug && meta.visibility !== 'team') return { allowed: true };
      const slug = receipt?.teamSlug || meta.teamSlug;
      const id = receipt?.teamId;
      const team = (id || slug) && teams.find(t => (!id || id === t.id) && (!slug || slug === t.slug)
        && (!meta.teamSlug || t.slug === meta.teamSlug));
      return { allowed: Boolean(team), teamSlug: team ? team.slug : undefined, visibility: 'team' as const };
    },
  };
}

export function skillOwner(content: string): Owner {
  const head = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1] ?? '';
  const clean = (s?: string) => s?.trim().replace(/^['"]|['"]$/g, '');
  return {
    visibility: clean(head.match(/^visibility:\s*(.+)$/m)?.[1])?.toLowerCase(),
    teamSlug: clean(head.match(/^(?:team_slug|teamSlug|orgSlug|org_slug):\s*(.+)$/m)?.[1]),
  };
}
