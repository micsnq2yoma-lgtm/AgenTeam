import { notifySessionActivityTransition } from '../../session-engine/activity-reporter';
import { desktopContextOf } from '../../../shared/agentMentions';
import { summarizeQueuedMessagePreview } from "../../../shared/systemReminder";
import type { ImagePayload } from '../types';
import type { ExternalRuntimeConfigPatch, ExternalRuntimeConfigSnapshot } from '../types';
import { canDrainExternalQueue, shouldQueueExternalSend } from '../external-queue-policy';
import { mergeRuntimeConfigPatches } from '../../session-core/runtime-config-policy';
import type { ChatQueueResponseMode } from '../../../shared/config-types';
import type { QueueStatusImage, QueueStatusItem, QueuedWorkAttachment, QueuedWorkSnapshot, TurnOwner } from '../../session-core/turn-queue';
import type { SessionMessage } from '../../types/session';
import type {
  ExternalConfigSource,
  ExternalQueuedConfigOperation,
  ExternalMessageOperation,
  ExternalQueuedMessageOperation,
  ExternalSendContext,
  ExternalSendResult,
  ExternalSessionState,
  ExternalTurnOperation,
} from './types';

const externalOperationQueue: ExternalTurnOperation[] = [];
const externalInFlightMessageOperations: ExternalMessageOperation[] = [];
/** Requests that failed admission before the user message entered history. */
const externalPreAdmissionRecovery = new Map<string, QueuedWorkSnapshot>();
let externalReservedDrainOperation: ExternalTurnOperation | null = null;
let externalAdmissionSeq = 0;
let externalQueueSeq = 0;
let externalConfigSeq = 0;
let externalOperationDrainInFlight = false;
let externalUserMsgSeq = 0;
let externalSendTail: Promise<unknown> | null = null;
let externalOperationGeneration = 0;

const EXTERNAL_MAX_QUEUE_SIZE = 50;

export class ExternalQueueGenerationStaleError extends Error {
  constructor() {
    super('External operation queue generation is stale');
    this.name = 'ExternalQueueGenerationStaleError';
  }
}

export function isExternalQueueGenerationStaleError(err: unknown): err is ExternalQueueGenerationStaleError {
  return err instanceof ExternalQueueGenerationStaleError;
}

export function getExternalOperationGeneration(): number {
  return externalOperationGeneration;
}

export function isCurrentExternalOperationGeneration(generation: number): boolean {
  return externalOperationGeneration === generation;
}

export function getExternalOperationQueueLength(): number {
  return externalOperationQueue.length;
}

export function hasExternalQueuedOperations(): boolean {
  return externalOperationQueue.length > 0;
}

export function isExternalOperationDrainInFlight(): boolean {
  return externalOperationDrainInFlight;
}

/** Existing direct-send owner occupancy. IM admission uses this promise itself
 * as the atomic signal that an earlier idle send already owns dispatch. */
export function hasExternalSendInFlight(): boolean {
  return externalSendTail !== null;
}

export function setExternalOperationDrainInFlight(value: boolean): void {
  notifySessionActivityTransition();
  externalOperationDrainInFlight = value;
}

export function queuedExternalMessageCount(): number {
  return externalOperationQueue.reduce((count, item) => count + (item.kind === 'message' ? 1 : 0), 0);
}

/** An explicit live selection supersedes older deferred permission intent. */
export function discardQueuedExternalPermissionConfig(): void {
  for (let index = externalOperationQueue.length - 1; index >= 0; index--) {
    const operation = externalOperationQueue[index];
    if (operation.kind !== 'config') continue;
    delete operation.patch.permissionMode;
    notifySessionActivityTransition();
    if (Object.keys(operation.patch).length === 0) externalOperationQueue.splice(index, 1);
  }
}

export function hasQueuedExternalConfigOperation(): boolean {
  return externalOperationQueue.some((item) => item.kind === 'config');
}

export function shouldQueueExternalOperation(
  state: ExternalSessionState,
  options?: {
    responseMode?: ChatQueueResponseMode;
    canSteerActiveTurn?: boolean;
  },
): boolean {
  return shouldQueueExternalSend({
    state,
    queueLength: externalOperationQueue.length,
    responseMode: options?.responseMode ?? 'turn',
    canSteerActiveTurn: options?.canSteerActiveTurn === true,
  }) || externalOperationDrainInFlight;
}

export function canDrainExternalOperations(state: ExternalSessionState, canSteerActiveTurn = false): boolean {
  return (canDrainExternalQueue(state, externalOperationQueue.length)
    || (state === 'running' && canSteerActiveTurn && externalOperationQueue.some(item => item.kind === 'message' && item.deliveryMode === 'realtime' && !item.forcePriority)))
    && !externalOperationDrainInFlight
    && externalSendTail === null;
}

export function nextExternalUserMessageId(): string {
  return `user-${Date.now()}-${externalUserMsgSeq++}`;
}

export function nextExternalQueueId(): string {
  return `xq-${Date.now()}-${externalQueueSeq++}`;
}

export function createExternalMessageOperation(input: {
  text: string;
  images?: ImagePayload[];
  context: ExternalSendContext;
  runtimeConfig: ExternalRuntimeConfigSnapshot;
  userMessage: SessionMessage;
  surfaceMode?: 'chat-replay' | 'queue-started';
  deliveryMode?: 'realtime' | 'turn';
  inputSource?: 'desktop' | 'im' | 'inbox';
  queueId?: string;
}): ExternalMessageOperation {
  const queueId = input.queueId ?? input.context.queueId ?? nextExternalQueueId();
  let settleDispatchAcceptance!: (result: ExternalSendResult) => void;
  const dispatchAcceptance = new Promise<ExternalSendResult>((resolve) => {
    settleDispatchAcceptance = resolve;
  });
  return {
    kind: 'message',
    deliveryMode: input.deliveryMode ?? 'turn',
    inputSource: input.inputSource,
    dispatchAcceptance,
    settleDispatchAcceptance,
    admissionOrder: externalAdmissionSeq++,
    queueId,
    text: input.text,
    images: input.images,
    context: { ...input.context, queueId },
    runtimeConfig: input.runtimeConfig,
    userProjection: {
      message: {
        ...input.userMessage,
        desktopQuery: input.context.desktopQuery,
        ...(input.context.clientRequestId ? {
          metadata: { ...input.userMessage.metadata, source: 'desktop' as const, clientRequestId: input.context.clientRequestId },
        } : {}),
        ...(input.context.asyncQuestionReply ? { asyncQuestionReply: input.context.asyncQuestionReply } : {}),
      },
      surfaceMode: input.surfaceMode ?? 'chat-replay',
      surfaced: false,
      inTranscript: false,
      persisted: false,
      retracted: false,
    },
  };
}

export async function withExternalMessageOperation<T>(
  operation: ExternalMessageOperation,
  dispatch: () => Promise<T>,
): Promise<T> {
  externalInFlightMessageOperations.push(operation);
  try {
    return await dispatch();
  } finally {
    const index = externalInFlightMessageOperations.indexOf(operation);
    if (index !== -1) externalInFlightMessageOperations.splice(index, 1);
  }
}

/** References to operations already owned by the queue, drain or direct dispatch. */
export function getExternalPendingMessageOperations(): readonly ExternalMessageOperation[] {
  return [...new Set([
    ...externalOperationQueue.filter((item): item is ExternalQueuedMessageOperation => item.kind === 'message'),
    ...(externalReservedDrainOperation?.kind === 'message' ? [externalReservedDrainOperation] : []),
    ...externalInFlightMessageOperations,
  ])];
}

export function getExternalPendingUserMessageProjections(sessionId: string): SessionMessage[] {
  return externalInFlightMessageOperations
    .filter(operation => (
      operation.context.sessionId === sessionId
      && operation.userProjection.surfaced
      && !operation.userProjection.persisted
      && !operation.userProjection.retracted
    ))
    .map(operation => operation.userProjection.message);
}

export function markExternalUserMessageSurfaced(operation: ExternalMessageOperation): void {
  operation.userProjection.surfaced = true;
}

export function markExternalUserMessageInTranscript(operation: ExternalMessageOperation): void {
  operation.userProjection.inTranscript = true;
}

export function markExternalUserMessagePersisted(operation: ExternalMessageOperation): void {
  operation.userProjection.persisted = true;
}

export function markExternalUserMessageRetracted(operation: ExternalMessageOperation): void {
  operation.userProjection.retracted = true;
}

export function enqueueExternalMessageOperation(input: {
  text: string;
  images?: ImagePayload[];
  context: ExternalSendContext;
  runtimeConfig: ExternalRuntimeConfigSnapshot;
  userMessage: SessionMessage;
  surfaceMode?: 'chat-replay' | 'queue-started';
  deliveryMode?: 'realtime' | 'turn';
  inputSource?: 'desktop' | 'im' | 'inbox';
  queueId?: string;
}): {
  queued: true;
  queueId: string;
  dispatchAcceptance: Promise<ExternalSendResult>;
} | { queued: false; error: string } {
  if (queuedExternalMessageCount() >= EXTERNAL_MAX_QUEUE_SIZE) {
    return { queued: false, error: '排队消息已达上限，请稍后再发' };
  }
  const operation = createExternalMessageOperation(input);
  return enqueueExistingExternalMessageOperation(operation);
}

/** Queue an already-admitted user intent without minting or rejecting it again. */
export function enqueueExistingExternalMessageOperation(
  operation: ExternalMessageOperation,
  generation = externalOperationGeneration,
): {
  queued: true;
  queueId: string;
  dispatchAcceptance: Promise<ExternalSendResult>;
} {
  if (!isCurrentExternalOperationGeneration(generation)) {
    throw new ExternalQueueGenerationStaleError();
  }
  const queueId = operation.queueId;
  const queuedOperation: ExternalQueuedMessageOperation = operation;
  const insertionIndex = externalOperationQueue.findIndex(
    item => !(
      item.kind === 'message' && item.forcePriority
    ) && item.admissionOrder > queuedOperation.admissionOrder,
  );
  notifySessionActivityTransition();
  if (insertionIndex === -1) {
    externalOperationQueue.push(queuedOperation);
  } else {
    externalOperationQueue.splice(insertionIndex, 0, queuedOperation);
  }
  return { queued: true, queueId, dispatchAcceptance: operation.dispatchAcceptance };
}

export function enqueueExternalConfigOperation(
  patch: ExternalRuntimeConfigPatch,
  source: ExternalConfigSource,
): number {
  const tail = externalOperationQueue[externalOperationQueue.length - 1];
  if (tail?.kind === 'config') {
    tail.patch = mergeRuntimeConfigPatches(tail.patch, patch);
    tail.source = source;
    return externalOperationQueue.length;
  }
  notifySessionActivityTransition();
  externalOperationQueue.push({
    kind: 'config',
    admissionOrder: externalAdmissionSeq++,
    opId: `xcfg-${Date.now()}-${externalConfigSeq++}`,
    patch,
    source,
  });
  return externalOperationQueue.length;
}

export function clearExternalQueueOperationsWithCancellation(): ExternalQueuedMessageOperation[] {
  const queuedMessages = externalOperationQueue
    .filter((item): item is ExternalQueuedMessageOperation => item.kind === 'message');
  for (const item of queuedMessages) {
    markExternalUserMessageRetracted(item);
    item.context.beforeDispatch?.cancel?.();
    item.settleDispatchAcceptance({ queued: false });
  }
  if (externalReservedDrainOperation?.kind === 'message') {
    queuedMessages.push(externalReservedDrainOperation);
    markExternalUserMessageRetracted(externalReservedDrainOperation);
    externalReservedDrainOperation.context.beforeDispatch?.cancel?.();
    externalReservedDrainOperation.settleDispatchAcceptance({
      queued: false,
    });
  }
  externalOperationQueue.length = 0;
  externalReservedDrainOperation = null;
  notifySessionActivityTransition();
  externalOperationDrainInFlight = false;
  externalSendTail = null;
  externalPreAdmissionRecovery.clear();
  externalOperationGeneration += 1;
  return queuedMessages;
}

export function clearExternalQueueWithCancellation(): string[] {
  return clearExternalQueueOperationsWithCancellation().map((item) => item.queueId);
}

export function cancelExternalQueuedMessageOperationsByOwner(owner: TurnOwner): ExternalQueuedMessageOperation[] {
  const matches = (item: ExternalQueuedMessageOperation) =>
    item.context.turnOwner?.kind === owner.kind
      && item.context.turnOwner.id === owner.id;
  const canceled: ExternalQueuedMessageOperation[] = [];
  for (let index = externalOperationQueue.length - 1; index >= 0; index -= 1) {
    const item = externalOperationQueue[index];
    if (item.kind !== 'message' || !matches(item)) continue;
    notifySessionActivityTransition();
    externalOperationQueue.splice(index, 1);
    markExternalUserMessageRetracted(item);
    item.context.beforeDispatch?.cancel?.();
    item.settleDispatchAcceptance({ queued: false });
    canceled.push(item);
  }
  return canceled;
}

export function cancelExternalQueuedMessagesByOwner(owner: TurnOwner): string[] {
  return cancelExternalQueuedMessageOperationsByOwner(owner).map((item) => item.queueId);
}

export function hasExternalQueuedMessageByOwner(owner: TurnOwner): boolean {
  const matches = (item: ExternalQueuedMessageOperation) =>
    item.context.turnOwner?.kind === owner.kind
      && item.context.turnOwner.id === owner.id;
  return externalOperationQueue.some(
    (item) => item.kind === 'message' && matches(item),
  ) || (
    externalReservedDrainOperation?.kind === 'message'
    && matches(externalReservedDrainOperation)
  );
}

export function consumeLeadingExternalConfigOps(): { patch: ExternalRuntimeConfigPatch; source: ExternalConfigSource } | null {
  let patch: ExternalRuntimeConfigPatch | null = null;
  let source: ExternalConfigSource = 'runtime-config';
  while (externalOperationQueue[0]?.kind === 'config') {
    notifySessionActivityTransition();
    const op = externalOperationQueue.shift() as ExternalQueuedConfigOperation;
    patch = mergeRuntimeConfigPatches(patch ?? {}, op.patch);
    source = op.source;
  }
  return patch ? { patch, source } : null;
}

export function shiftExternalOperation(): ExternalTurnOperation | undefined {
  notifySessionActivityTransition();
  return externalOperationQueue.shift();
}

export function reserveExternalOperationForDrain(realtimeOnly = false): ExternalTurnOperation | undefined {
  const index = realtimeOnly
    ? externalOperationQueue.findIndex(item => item.kind === 'message' && item.deliveryMode === 'realtime' && !item.forcePriority)
    : 0;
  notifySessionActivityTransition();
  externalReservedDrainOperation = index < 0 ? null : externalOperationQueue.splice(index, 1)[0] ?? null;
  return externalReservedDrainOperation ?? undefined;
}

export function releaseExternalDrainReservation(item: ExternalTurnOperation | undefined): void {
  if (!item) return;
  if (externalReservedDrainOperation === item) {
    externalReservedDrainOperation = null;
  }
}

export function unshiftExternalOperation(item: ExternalTurnOperation): void {
  externalOperationQueue.unshift(item);
}

export function moveExternalQueuedMessageToFront(queueId: string): boolean {
  const idx = externalOperationQueue.findIndex(q => q.kind === 'message' && q.queueId === queueId);
  if (idx < 0) return false;
  const item = externalOperationQueue[idx] as ExternalQueuedMessageOperation;
  item.forcePriority = true;
  if (idx > 0) {
    notifySessionActivityTransition();
    externalOperationQueue.splice(idx, 1);
    externalOperationQueue.unshift(item);
  }
  return true;
}

export function cancelExternalQueuedMessageOperation(queueId: string): ExternalQueuedMessageOperation | null {
  const idx = externalOperationQueue.findIndex(q => q.kind === 'message' && q.queueId === queueId);
  if (idx < 0) return null;
  notifySessionActivityTransition();
  const [item] = externalOperationQueue.splice(idx, 1) as ExternalQueuedMessageOperation[];
  markExternalUserMessageRetracted(item);
  item.context.beforeDispatch?.cancel?.();
  item.settleDispatchAcceptance({ queued: false });
  return item;
}

export function cancelExternalQueuedMessage(queueId: string): string | null {
  return cancelExternalQueuedMessageOperation(queueId)?.text ?? null;
}

export function cancelExternalQueuedMessageByRequestId(
  requestId: string,
): ExternalQueuedMessageOperation | null {
  const item = externalOperationQueue.find(
    (candidate): candidate is ExternalQueuedMessageOperation => (
      candidate.kind === 'message' && candidate.context.requestId === requestId
    ),
  );
  return item ? cancelExternalQueuedMessageOperation(item.queueId) : null;
}

/** A reserved item is already owned by the drain; callers may signal its
 * dispatch guard/promotion, but must not remove or settle it themselves. */
export function getExternalReservedMessageByRequestId(
  requestId: string,
): ExternalQueuedMessageOperation | null {
  return externalReservedDrainOperation?.kind === 'message'
    && externalReservedDrainOperation.context.requestId === requestId
    ? externalReservedDrainOperation
    : null;
}

export function settleExternalMessageOperation(
  item: ExternalMessageOperation,
  result: ExternalSendResult,
): void {
  item.settleDispatchAcceptance(result);
}

export function externalOperationToQueueImages(
  operation: ExternalMessageOperation,
): QueueStatusImage[] | undefined {
  const attachments = operation.userProjection.message.attachments;
  if (attachments && attachments.length > 0) {
    const images: QueueStatusImage[] = [];
    for (const att of attachments) {
      if (!att.mimeType.startsWith('image/')) continue;
      images.push({
        id: att.id,
        name: att.name,
        mimeType: att.mimeType,
        ...(att.path ? { relativePath: att.path } : {}),
      });
    }
    if (images.length > 0) return images;
  }
  if (!operation.images || operation.images.length === 0) return undefined;
  return operation.images.map((img, index) => ({
    id: img.id || `img-${index}`,
    name: img.name,
    mimeType: img.mimeType,
    sizeBytes: img.sizeBytes,
    ...('relativePath' in img && img.relativePath ? { relativePath: img.relativePath } : {}),
  }));
}

export function getExternalQueueStatusSnapshot(): QueueStatusItem[] {
  const items: QueueStatusItem[] = [];
  const seenIds = new Set<string>();
  const appendMessage = (q: ExternalQueuedMessageOperation): void => {
    if (seenIds.has(q.queueId)) return;
    seenIds.add(q.queueId);
    const images = externalOperationToQueueImages(q);
    items.push({
      id: q.queueId,
      messagePreview: summarizeQueuedMessagePreview(q.text, { hasImages: Boolean(images?.length) }),
      agentMentions: q.context.desktopQuery?.agentMentions,
      primaryContext: desktopContextOf(q.context.desktopQuery?.primaryContext),
      ...(images ? { images } : {}),
      ...(q.context.asyncQuestionReply ? { asyncQuestionReply: q.context.asyncQuestionReply } : {}),
    });
  };
  if (
    externalReservedDrainOperation?.kind === 'message'
    && !externalReservedDrainOperation.userProjection.surfaced
    && !externalReservedDrainOperation.userProjection.retracted
  ) {
    appendMessage(externalReservedDrainOperation);
  }
  for (const op of externalOperationQueue) {
    if (op.kind === 'message') appendMessage(op);
  }
  return items;
}

function externalQueuedWorkAttachments(
  operation: ExternalMessageOperation,
): QueuedWorkAttachment[] | undefined {
  const attachments = operation.userProjection.message.attachments;
  if (attachments && attachments.length > 0) {
    const imageSizes = new Map<string, number>();
    for (const img of operation.images ?? []) {
      if (typeof img.sizeBytes !== 'number') continue;
      if (img.id) imageSizes.set(`id:${img.id}`, img.sizeBytes);
      imageSizes.set(`name:${img.name}`, img.sizeBytes);
    }
    return attachments.map((att) => {
      const sizeBytes = imageSizes.get(`id:${att.id}`) ?? imageSizes.get(`name:${att.name}`);
      return {
        id: att.id,
        name: att.name,
        ...(att.mimeType ? { mimeType: att.mimeType } : {}),
        ...(typeof sizeBytes === 'number' ? { sizeBytes } : {}),
        ...(att.path ? { relativePath: att.path } : {}),
        ...(att.mimeType ? { isImage: att.mimeType.startsWith('image/') } : {}),
      };
    });
  }
  if (!operation.images || operation.images.length === 0) return undefined;
  return operation.images.map((img, index) => ({
    id: img.id || `img-${index}`,
    name: img.name,
    mimeType: img.mimeType,
    ...(typeof img.sizeBytes === 'number' ? { sizeBytes: img.sizeBytes } : {}),
    ...('relativePath' in img && img.relativePath ? { relativePath: img.relativePath } : {}),
    ...(img.mimeType ? { isImage: img.mimeType.startsWith('image/') } : {}),
  }));
}

/**
 * Keep the exact user request (and saved attachment refs) durable when egress
 * restricts a turn before admission ever persisted the user message.
 */
export function preserveExternalPreAdmissionRecovery(
  operation: ExternalMessageOperation,
): void {
  const attachments = externalQueuedWorkAttachments(operation);
  if (!operation.text && (!attachments || attachments.length === 0)) return;
  const preview = summarizeQueuedMessagePreview(operation.text, {
    hasImages: Boolean(attachments?.length),
  })
    || attachments?.map((att) => att.name).join(', ').slice(0, 100)
    || '';
  externalPreAdmissionRecovery.set(operation.queueId, {
    queueId: operation.queueId,
    runtimeQueue: 'external',
    preview,
    payload: {
      text: operation.text,
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
    },
  });
}

export function clearExternalPreAdmissionRecovery(queueId: string | undefined): boolean {
  return queueId ? externalPreAdmissionRecovery.delete(queueId) : false;
}

export function takeExternalPreAdmissionRecovery(
  queueId: string | undefined,
): QueuedWorkSnapshot | null {
  if (!queueId) return null;
  const preserved = externalPreAdmissionRecovery.get(queueId) ?? null;
  if (preserved) externalPreAdmissionRecovery.delete(queueId);
  return preserved;
}

export function clearAllExternalPreAdmissionRecovery(): boolean {
  const hadPreserved = externalPreAdmissionRecovery.size > 0;
  externalPreAdmissionRecovery.clear();
  return hadPreserved;
}

export function getExternalQueuedWorkSnapshot(): QueuedWorkSnapshot[] {
  const items: QueuedWorkSnapshot[] = [];
  const seen = new Set<string>();
  const append = (q: ExternalMessageOperation): void => {
    if (seen.has(q.queueId)) return;
    const attachments = externalQueuedWorkAttachments(q);
    if (!q.text && (!attachments || attachments.length === 0)) return;
    seen.add(q.queueId);
    const preview = summarizeQueuedMessagePreview(q.text, { hasImages: Boolean(attachments?.length) })
      || attachments?.map(att => att.name).join(', ').slice(0, 100)
      || '';
    items.push({
      queueId: q.queueId,
      runtimeQueue: 'external',
      preview,
      payload: {
        text: q.text,
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
      },
    });
  };
  if (
    externalReservedDrainOperation?.kind === 'message'
    && !externalReservedDrainOperation.userProjection.surfaced
    && !externalReservedDrainOperation.userProjection.retracted
  ) {
    append(externalReservedDrainOperation);
  }
  for (const op of externalOperationQueue) {
    if (op.kind === 'message') append(op);
  }
  for (const preserved of externalPreAdmissionRecovery.values()) {
    if (seen.has(preserved.queueId)) continue;
    seen.add(preserved.queueId);
    items.push(preserved);
  }
  return items;
}

export function chainExternalSend<T>(
  dispatch: () => Promise<T>,
  generation = externalOperationGeneration,
): Promise<T> {
  const run = (): Promise<T> => {
    if (!isCurrentExternalOperationGeneration(generation)) {
      return Promise.reject(new ExternalQueueGenerationStaleError());
    }
    try {
      return Promise.resolve(dispatch());
    } catch (error) {
      return Promise.reject(error);
    }
  };
  // Keep dispatch on the promise boundary: several callers finish binding
  // request/turn ownership immediately after enqueue returns. The tail itself
  // is assigned synchronously, which is the admission claim other IM calls see.
  const predecessor = externalSendTail ?? Promise.resolve();
  const task = predecessor.then(run);
  const tracked = task.then(
    () => undefined,
    () => undefined,
  ).finally(() => {
    notifySessionActivityTransition();
    if (externalSendTail === tracked) externalSendTail = null;
  });
  notifySessionActivityTransition();
  externalSendTail = tracked;
  return task;
}
