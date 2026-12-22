/**
 * Renderer view of the Rust `KnowledgeStore`, `KnowledgeIngestManager` and `SearchEngine`
 * records. The Rust Store stays the only authority; the UI only projects what `cmd_kb_*`
 * returns and refetches on user mutations or `knowledge:changed` events.
 */
export type KnowledgeCurationMode = 'auto' | 'manual' | 'off';
export type KnowledgeAgentWriteAccess = 'curator-only' | 'bound-sessions';
export type KnowledgeSourceKind = 'file' | 'note' | 'wiki' | 'linked-file';
export type KnowledgeSourceStatus =
  | 'queued'
  | 'converting'
  | 'chunking'
  | 'ready'
  | 'failed'
  | 'cancelled'
  | 'interrupted';
export type KnowledgeSearchStatus = 'pending' | 'indexed' | 'failed';
export type KnowledgeMetadataOrigin = 'agent' | 'user';
export type KnowledgeMetadataKey =
  | 'summary'
  | 'tags'
  | 'category'
  | 'docType'
  | 'date'
  | 'entities'
  | 'language'
  | 'duplicateOf';

export interface KnowledgeLinkedFolder {
  path: string;
  organizeAllowed: boolean;
  gitConfirmed: boolean;
  isGitWorkTree: boolean;
}

export interface LinkedFolderScanSummary {
  discovered: number;
  added: number;
  updated: number;
  moved: number;
  removed: number;
  skipped: number;
}

export interface LinkedFolderAttachResult {
  folder: KnowledgeLinkedFolder;
  summary: LinkedFolderScanSummary;
}

export type OrganizePlanStatus =
  | 'pending_review'
  | 'approved'
  | 'executing'
  | 'completed'
  | 'partially_completed'
  | 'interrupted'
  | 'rejected'
  | 'stale';

export type OrganizeOpKind = 'mkdir' | 'move' | 'rename';

export type OrganizeItemStatus =
  | 'pending'
  | 'succeeded'
  | 'conflict'
  | 'failed'
  | 'skipped'
  | 'undone'
  | 'undo_skipped_modified'
  | 'undo_conflict'
  | 'undo_failed';

export interface OrganizePlanItem {
  id: string;
  kind: OrganizeOpKind;
  folderRoot: string;
  sourceRel?: string;
  targetRel: string;
  reason: string;
  sourceId?: string;
  affectedMarkdownLinks: number;
  defaultSelected: boolean;
  approved: boolean;
  overrideTargetRel?: string;
  status: OrganizeItemStatus;
  error?: string;
}

export interface OrganizePlan {
  id: string;
  kbId: string;
  status: OrganizePlanStatus;
  createdAt: string;
  expiresAt: string;
  updatedAt: string;
  items: OrganizePlanItem[];
}

export interface ItemApprovalDecision {
  itemId: string;
  approved: boolean;
  overrideTargetRel?: string;
}

export interface ApprovalDecision {
  reject?: boolean;
  items?: ItemApprovalDecision[];
}

export interface UndoReport {
  planId: string;
  undone: string[];
  skippedModified: string[];
  conflicts: string[];
  failed: string[];
}

export interface KnowledgeBaseRecord {
  id: string;
  name: string;
  description: string;
  curatorAgentId?: string;
  curationMode: KnowledgeCurationMode;
  curationIntervalMinutes: number;
  agentWriteAccess: KnowledgeAgentWriteAccess;
  wikiEnabled: boolean;
  pendingCategories: string[];
  pendingCategoryReasons?: Record<string, string>;
  linkedFolders?: KnowledgeLinkedFolder[];
  /** Pool items this knowledge base includes besides its own sources. */
  scope?: KnowledgeScope;
}

/** Feed ids a knowledge base scope can include. */
export type KnowledgeScopeFeed = 'record' | 'plaud';

export interface KnowledgeScope {
  feeds?: KnowledgeScopeFeed[];
  tags?: string[];
  pinned?: string[];
}

/** `imported` marks sources added to a knowledge base before feeds existed. */
export type KnowledgeFeedId = KnowledgeScopeFeed | 'imported';

export interface KnowledgeFeed {
  id: KnowledgeScopeFeed;
  enabled: boolean;
}

export interface KnowledgeStreamItem {
  homeKbId: string;
  sourceId: string;
  feed: KnowledgeFeedId;
  title: string;
  occurredAtMs: number;
  admission: 'admitted' | 'pending';
  inKbs: string[];
  owner?: { kind: string; id: string; revision: number };
}

export interface KnowledgeStreamPage {
  items: KnowledgeStreamItem[];
  nextCursor?: string;
}

export interface KnowledgeStreamQuery {
  cursor?: string;
  feed?: KnowledgeFeedId;
  kbId?: string;
  limit?: number;
}

export interface KnowledgeBaseCreateInput {
  name: string;
  description?: string;
  locale?: string;
  curatorAgentId?: string;
  curationMode?: KnowledgeCurationMode;
  curationIntervalMinutes?: number;
}

export interface KnowledgeBaseUpdateInput {
  name?: string;
  description?: string;
  curatorAgentId?: string | null;
  curationMode?: KnowledgeCurationMode;
  curationIntervalMinutes?: number;
  agentWriteAccess?: KnowledgeAgentWriteAccess;
  wikiEnabled?: boolean;
}

export interface KnowledgeBaseStats {
  kbId: string;
  sourceCount: number;
  storageBytes: number;
  searchMode: string;
  pendingCurationCount: number;
}

export interface KnowledgeMetadataField<T = unknown> {
  value: T;
  origin: KnowledgeMetadataOrigin;
  updatedAt: string;
}

export interface SourceFingerprint {
  size: number;
  mtimeMs: number;
}

export interface ChunkPosition {
  row: number;
  column: number;
  byteOffset: number;
}

export interface KnowledgeSourceView {
  id: string;
  displayName?: string;
  kind: KnowledgeSourceKind;
  currentPath?: string;
  contentHash?: string;
  fileFingerprint?: SourceFingerprint;
  status: KnowledgeSourceStatus;
  metadata: Partial<Record<KnowledgeMetadataKey, KnowledgeMetadataField>>;
  curationPending: boolean;
  jobId?: string;
  ingestError?: string;
  ingestSuggestion?: string;
  ingestPosition?: ChunkPosition;
  searchStatus: KnowledgeSearchStatus;
}

export interface IngestJob {
  id: string;
  kbId: string;
  sourceId: string;
  status: KnowledgeSourceStatus;
  error?: string;
  suggestion?: string;
  position?: ChunkPosition;
}

export interface ImportReceipt {
  sourceId: string;
  job?: IngestJob;
  duplicate: boolean;
}

export interface ImportFailure {
  code: string;
  suggestion: string;
}

export type ImportOutcome =
  | { outcome: 'accepted'; receipt: ImportReceipt }
  | { outcome: 'rejected'; error: ImportFailure };

export interface KnowledgeChunk {
  chunkId: string;
  ordinal: number;
  headingPath: string[];
  page?: number;
  prefix: string;
  text: string;
  byteRange: [number, number];
  utf16Range: [number, number];
}

export interface KnowledgeSearchFilters {
  tag?: string;
  category?: string;
  docType?: string;
}

export interface KnowledgeSearchHit {
  reference: string;
  kbId: string;
  sourceId: string;
  chunkId: string;
  title: string;
  prefix: string;
  page?: number;
  snippet: string;
  score: number;
}

export interface KnowledgeSearchResult {
  mode: string;
  hits: KnowledgeSearchHit[];
  bm25Hits?: KnowledgeSearchHit[];
  vectorHits?: KnowledgeSearchHit[];
  degradedReason?: string;
}

export interface WikiPageEntry {
  path: string;
  sizeBytes: number;
  updatedAtMs?: number;
}

export type LintKind = 'contradiction' | 'stale' | 'orphan' | 'missing-citation';

export interface LintItem {
  kind: LintKind;
  page: string;
  message: string;
  refs: string[];
}

export interface LintReport {
  version: number;
  generatedAt: string;
  items: LintItem[];
}

export interface LintReportEntry {
  id: string;
  report: LintReport;
}

export type RuleDocKind = 'organize-rules' | 'wiki-schema';

export type MetadataOutcome =
  | { status: 'updated' }
  | { status: 'rejected'; code: string };

export interface KnowledgeChangeEvent {
  kind: 'kb-upserted' | 'kb-removed' | 'source-upserted' | 'source-removed' | 'metadata-changed' | 'resync';
  kbId: string;
  sourceId?: string;
}

/** Bounded error shape of the Store commands (`KnowledgeErrorCode` in shared/knowledge). */
export interface EmbeddingConnectionTestResult {
  ok: boolean;
  dimension?: number;
  modelRevision?: string;
  latencyMs: number;
  errorKind?: string;
  statusCode?: number;
}

export type SourceEmbeddingStatusKind =
  | 'pending'
  | 'embedding'
  | 'ready'
  | 'failed'
  | 'skipped';

export interface SourceEmbeddingProgress {
  kbId: string;
  sourceId: string;
  status: SourceEmbeddingStatusKind;
  embeddedChunks: number;
  totalChunks: number;
  estimatedTokens: number;
  modelRevision?: string;
  errorKind?: string;
}

export interface LibraryEmbeddingSummary {
  kbId: string;
  enabled: boolean;
  activeModelRevision?: string;
  activeDimension?: number;
  embeddedChunks: number;
  totalChunks: number;
  estimatedTokens: number;
  readySources: number;
  pendingSources: number;
  embeddingSources: number;
  failedSources: number;
  skippedSources: number;
  lastErrorKind?: string;
}

/** Bounded error shape of the Store commands (`KnowledgeErrorCode` in shared/knowledge). */
export interface KnowledgeCommandError {
  code?: string;
  message?: string;
}
