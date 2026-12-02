import {
  assertKnownProductSystemSkillRequirement,
  TASK_ALIGNMENT_SKILL_REQUIREMENT,
} from "../../shared/systemSkills";
import { desktopContextOf } from "../../shared/agentMentions";
import {
  activeAgentSnapshots,
  queryAgentSelectors,
  agentMentionSnapshotSchema,
  composeQueryReminder,
  type PreparedAgentMention,
} from "../../shared/agentMentions";
import {
  agentDiscoverySchema,
  validateMentionAgent,
  discoveryContext,
} from "../../shared/agentDiscovery";
import type { DesktopMessageRequest } from "./types";
import { getSessionMetadata } from "../SessionStore";
import {
  querySessionMentionIds,
  type SessionReference,
} from "../../shared/sessionMentions";

/** `@Session-id:` tokens that name an existing Session become references; an
 * unknown or mistyped id stays ordinary text. The assistant still reads the
 * history through `agenteam session get`, which performs its own checks. */
export function resolveSessionReferences(
  text: string,
  workspacePath: string,
  lookup: typeof getSessionMetadata = getSessionMetadata,
): SessionReference[] {
  return querySessionMentionIds(text).flatMap((sessionId) => {
    const metadata = lookup(sessionId);
    if (!metadata) return [];
    const folder = metadata.agentDir.split(/[\\/]/u).filter(Boolean).pop() ?? metadata.agentDir;
    return [{
      sessionId,
      title: metadata.title || sessionId,
      workspaceName: folder,
      sameWorkspace: metadata.agentDir === workspacePath,
    }];
  });
}

/** Query metadata is prepared once by the common facade. Text that resembles
 * XML is never promoted into a trusted product context. Discovery grants no
 * execution permission; the CLI still performs the real admission checks. */
export async function prepareDesktopQuery(
  request: DesktopMessageRequest,
): Promise<{ request: DesktopMessageRequest; needsReselect: boolean }> {
  // Typed product context carries its admission contract, including older
  // annotations created before requirements were persisted. Never infer from XML.
  const requiredSystemSkill =
    request.requiredSystemSkill ??
    (desktopContextOf(request.queryPrimaryContext)?.kind === "task-discussion"
      ? TASK_ALIGNMENT_SKILL_REQUIREMENT
      : undefined);
  if (requiredSystemSkill)
    assertKnownProductSystemSkillRequirement(requiredSystemSkill);
  request = { ...request, requiredSystemSkill };
  const sessionReferences = resolveSessionReferences(request.text, request.workspacePath);
  const references = sessionReferences.length ? { sessionReferences } : {};
  const selectors = queryAgentSelectors(request.text);
  if (!selectors.length)
    return {
      request: {
        ...request,
        desktopQuery:
          request.queryPrimaryContext || requiredSystemSkill || request.queryMemoryRefresh || sessionReferences.length
            ? {
                visibleText: request.text,
                requiredSystemSkill,
                ...references,
                primaryContext: request.queryPrimaryContext,
                memoryRefresh: request.queryMemoryRefresh,
              }
            : undefined,
        text: composeQueryReminder({
          visibleText: request.text,
          primaryContext: request.queryPrimaryContext,
          sessionReferences,
          memoryRefresh: request.queryMemoryRefresh,
        }),
      },
      needsReselect: false,
    };
  const snapshots = activeAgentSnapshots(
    request.text,
    (request.agentMentions ?? []).map((snapshot) =>
      agentMentionSnapshotSchema.parse(snapshot),
    ),
  );
  const { getAgentDiscovery } = await import("../agent-network/discovery");
  // A network/discovery outage must not reject an otherwise valid user query.
  const response = await getAgentDiscovery().catch(() => null);
  const discovery = agentDiscoverySchema.safeParse(response);
  const current = discovery.success ? discovery.data : null;
  const available = new Map(
    current?.items.map((item) => [item.selector, item]) ?? [],
  );
  const saved = new Map(
    snapshots.map((snapshot) => [snapshot.agent.selector, snapshot]),
  );
  const mentions: PreparedAgentMention[] = [];
  for (const selector of selectors) {
    const agent = available.get(selector);
    if (agent) {
      mentions.push({
        agent: validateMentionAgent(agent),
        availability: "available",
      });
      continue;
    }
    const snapshot = saved.get(selector);
    const scope =
      snapshot && current ? discoveryContext(current, snapshot.agent) : null;
    if (
      snapshot &&
      !snapshot.agent.isLocal &&
      scope &&
      snapshot.authGeneration === scope.authGeneration &&
      snapshot.principalId === scope.principalId &&
      snapshot.networkId === scope.networkId &&
      snapshot.agent.source?.networkId === scope.networkId
    ) {
      mentions.push({
        agent: validateMentionAgent(snapshot.agent),
        availability: "unavailable",
      });
    }
    // Unknown/pasted/cross-account tokens remain visible ordinary text. Never
    // guess a same-name target or reuse another account's saved metadata.
  }
  return {
    request: {
      ...request,
      desktopQuery: {
        visibleText: request.text,
        requiredSystemSkill,
        agentMentions: mentions.map(({ agent }) => {
          const scope = discoveryContext(current!, agent)!;
          return {
            agent,
            authGeneration: scope.authGeneration,
            principalId: scope.principalId,
            networkId: scope.networkId,
          };
        }),
        ...references,
        primaryContext: request.queryPrimaryContext,
        memoryRefresh: request.queryMemoryRefresh,
      },
      text: composeQueryReminder({
        visibleText: request.text,
        primaryContext: request.queryPrimaryContext,
        agentMentions: mentions,
        sessionReferences,
        memoryRefresh: request.queryMemoryRefresh,
      }),
    },
    needsReselect: mentions.length !== selectors.length,
  };
}
