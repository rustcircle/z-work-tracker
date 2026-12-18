// Typed wrappers for the backend's commands. The frontend never sends a timestamp for time logging.
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';

import type {
  PatchReply,
  TaskExpected,
  AfterDraftTime,
  ArchiveBeforeResult,
  AuditEntry,
  AutostartInfo,
  BackupInfo,
  CorrectionInput,
  DraftTimeResult,
  ExportRequest,
  GapDecision,
  JoinChoice,
  ManualEntryInput,
  PauseInput,
  PdfRequest,
  PdfSaved,
  RestorePreview,
  SavedColor,
  SummaryPreview,
  SummaryRequest,
  TagInput,
  TakeOverExpected,
  TakeOverMode,
  TakeOverPreview,
  TakeOverResult,
  TemplateInput,
  FolderPreview,
  MovePreview,
  MoveProgress,
  MoveResult,
  ProjectInput,
  RichDoc,
  RateInput,
  RoundingInput,
  ShiftInput,
  Snapshot,
  SubtaskTagsExpected,
  SubtaskTagsReply,
  SyncProvider,
  TaskInput, TaskPatch,
  Theme,
  TransitionResult,
  VersionList,
  WithId,
} from './types';

export const api = {
  getSnapshot: () => invoke<Snapshot>('get_snapshot'),
  createProject: (input: ProjectInput) => invoke<SavedColor>('create_project', { input }),
  updateProject: (id: string, input: ProjectInput) => invoke<SavedColor>('update_project', { id, input }),
  setProjectArchived: (id: string, archived: boolean) => invoke<Snapshot>('set_project_archived', { id, archived }),
  deleteProject: (id: string) => invoke<Snapshot>('delete_project', { id }),
  createTask: (input: TaskInput) => invoke<WithId>('create_task', { input }),
  updateTask: (id: string, input: TaskInput) => invoke<Snapshot>('update_task', { id, input }),
  /** Edits only the fields given, and with `expected` only those still holding what the editor showed, so an autosave never replaces another device's newer edit. */
  patchTask: (id: string, patch: TaskPatch, expected?: TaskExpected) => invoke<PatchReply>('patch_task', expected ? { id, patch, expected } : { id, patch }),
  deleteDraft: (id: string) => invoke<Snapshot>('delete_draft', { id }),
  /** Deletes a task of any state with everything logged on it. `restoreTask` brings it back for 32 days (`Snapshot.recentlyDeleted`), and after that only a backup does. The backend refuses with a `conflict` while the task runs on any device or its time is on a live billing summary. */
  deleteTask: (id: string) => invoke<Snapshot>('delete_task', { id }),
  /**
   * Archives a task by hand, or with `archived: false` puts it back. An archived task stays in the snapshot and counts everywhere, but can't be
   * started, resumed or continued. The backend refuses with a `conflict` for a draft (any `archived`) and for a running task (to archive it); setting
   * what the task already is changes nothing.
   */
  setTaskArchived: (id: string, archived: boolean) => invoke<Snapshot>('set_task_archived', { id, archived }),
  /**
   * Archives every stopped task that was last worked before `before`: an ISO instant, the local midnight of the day the user chose, which the
   * page works out. `count` is how many it archived, none when nothing qualified.
   */
  archiveTasksBefore: (before: string) => invoke<ArchiveBeforeResult>('archive_tasks_before', { before }),
  /** Brings back a task deleted in the last 32 days (`Snapshot.recentlyDeleted`), with everything logged on it. The backend refuses with a `conflict` for any other task. */
  restoreTask: (id: string) => invoke<Snapshot>('restore_task', { id }),
  startTask: (id: string) => invoke<TransitionResult>('start_task', { id }),
  resumeTask: (id: string) => invoke<TransitionResult>('resume_task', { id }),
  pauseTask: (id: string) => invoke<Snapshot>('pause_task', { id }),
  stopTask: (id: string) => invoke<Snapshot>('stop_task', { id }),
  saveShift: (input: ShiftInput) => invoke<WithId>('save_shift', { input }),
  deleteShift: (shiftId: string) => invoke<Snapshot>('delete_shift', { shiftId }),
  setRate: (input: RateInput) => invoke<Snapshot>('set_rate', { input }),
  /** Takes one price version away, so the one before it applies again. Taking away one that has started changes past earnings, so the backend refuses with a `conflict` unless `confirmRetroactive` is true. Billing summaries keep their amounts. */
  deleteRateVersion: (id: string, confirmRetroactive: boolean) => invoke<Snapshot>('delete_rate_version', { id, confirmRetroactive }),
  setRounding: (input: RoundingInput, today: string) => invoke<Snapshot>('set_rounding', { input, today }),
  deleteRounding: (id: string) => invoke<Snapshot>('delete_rounding', { id }),
  setSetting: (key: string, value: unknown) => invoke<Snapshot>('set_setting', { key, value }),
  setTheme: (theme: Theme) => invoke<Snapshot>('set_theme', { theme }),
  setHideEarnings: (hide: boolean) => invoke<Snapshot>('set_hide_earnings', { hide }),
  markClientZonePromptDone: () => invoke<Snapshot>('mark_client_zone_prompt_done'),
  markSyncPromptDone: () => invoke<Snapshot>('mark_sync_prompt_done'),
  dismissNotice: (id: string) => invoke<Snapshot>('dismiss_notice', { id }),
  addSyncTarget: (provider: SyncProvider, root: string) => invoke<Snapshot>('add_sync_target', { provider, root }),
  removeSyncTarget: (root: string) => invoke<Snapshot>('remove_sync_target', { root }),
  pickSyncFolder: () => invoke<string | null>('pick_sync_folder'),
  previewSyncFolder: (root: string) => invoke<FolderPreview>('preview_sync_folder', { root }),
  syncNow: () => invoke<Snapshot>('sync_now'),
  previewSyncMove: (from: string | null, to: string) => invoke<MovePreview>('preview_sync_move', { from, to }),
  /** Rejects with a message on failure, and then no setting has changed. */
  moveSyncTarget: (from: string | null, to: string, provider: SyncProvider, replacing: boolean) => invoke<MoveResult>('move_sync_target', { from, to, provider, replacing }),
  exportXlsx: (request: ExportRequest) => invoke<string | null>('export_xlsx', { request }),
  exportCsv: (request: ExportRequest) => invoke<string | null>('export_csv', { request }),
  getAutostart: () => invoke<boolean>('get_autostart'),
  setAutostart: (enabled: boolean) => invoke<boolean>('set_autostart', { enabled }),
  ackHideNotice: () => invoke<void>('ack_hide_notice'),
  quitApp: () => invoke<void>('quit_app'),

  // Manual entries and corrections. An `overlap` error means the span clashes with logged time; the page
  // may ask again with `allowOverlap`. Billed time can't change until its summary is voided.
  addManualEntry: (input: ManualEntryInput) => invoke<WithId>('add_manual_entry', { input }),
  /** Time worked before a draft started, entered on it, and the draft started, paused or finished, in one step. */
  addDraftTime: (input: ManualEntryInput, then: AfterDraftTime) => invoke<DraftTimeResult>('add_draft_time', { input, then }),
  correctSegment: (input: CorrectionInput) => invoke<Snapshot>('correct_segment', { input }),
  voidSegment: (id: string, reason: string) => invoke<Snapshot>('void_segment', { id, reason }),
  restoreSegment: (id: string, reason: string) => invoke<Snapshot>('restore_segment', { id, reason }),
  getAudit: (entityId: string | null) => invoke<AuditEntry[]>('get_audit', { entityId }),
  // Time away and billable pauses.
  decideGap: (id: string, decision: GapDecision) => invoke<Snapshot>('decide_gap', { id, decision }),
  markBillablePause: (input: PauseInput) => invoke<WithId>('mark_billable_pause', { input }),
  unmarkBillablePause: (id: string) => invoke<Snapshot>('unmark_billable_pause', { id }),
  setActiveSubtask: (taskId: string, subtaskId: string | null) => invoke<Snapshot>('set_active_subtask', { taskId, subtaskId }),
  /**
   * Gives a subtask some of its task's tags (an empty list is "No tag"), or with `null` puts it back on "Same as task".
   * With `expected`, what the row showed, a stale edit is refused: the reply says `conflict` and nothing is written.
   */
  setSubtaskTags: (taskId: string, subtaskId: string, tags: string[] | null, expected?: SubtaskTagsExpected) =>
    invoke<SubtaskTagsReply>('set_subtask_tags', expected ? { taskId, subtaskId, tags, expected } : { taskId, subtaskId, tags }),
  // Tags and templates.
  saveTag: (input: TagInput) => invoke<SavedColor>('save_tag', { input }),
  deleteTag: (id: string) => invoke<Snapshot>('delete_tag', { id }),
  saveTemplate: (input: TemplateInput) => invoke<WithId>('save_template', { input }),
  deleteTemplate: (id: string) => invoke<Snapshot>('delete_template', { id }),
  taskFromTemplate: (id: string, projectId: string | null) => invoke<WithId>('task_from_template', { id, projectId }),
  // Billing summaries: for the user's own guidance, never an invoice.
  summaryPreview: (request: SummaryRequest) => invoke<SummaryPreview>('summary_preview', { request }),
  createSummary: (request: SummaryRequest) => invoke<WithId>('create_summary', { request }),
  voidSummary: (id: string) => invoke<Snapshot>('void_summary', { id }),
  setDevicePrefix: (prefix: string) => invoke<Snapshot>('set_device_prefix', { prefix }),
  exportSummaryCsv: (id: string) => invoke<string | null>('export_summary_csv', { id }),
  // PDF timesheet and its logo (PNG, kept on this computer only).
  exportPdf: (request: PdfRequest) => invoke<PdfSaved>('export_pdf', { request }),
  pickPdfLogo: () => invoke<Snapshot>('pick_pdf_logo'),
  clearPdfLogo: () => invoke<Snapshot>('clear_pdf_logo'),
  // Backups and reminders.
  listBackups: () => invoke<BackupInfo[]>('list_backups'),
  restoreBackup: (name: string) => invoke<Snapshot>('restore_backup', { name }),
  setBackupKeep: (keep: number) => invoke<Snapshot>('set_backup_keep', { keep }),
  snoozeReminder: (minutes: number) => invoke<Snapshot>('snooze_reminder', { minutes }),
  // Gap-fill round.
  revertShiftVersion: (versionId: string) => invoke<Snapshot>('revert_shift_version', { versionId }),
  requestRemotePause: (taskId: string) => invoke<Snapshot>('request_remote_pause', { taskId }),
  /** A durable local draft of what is being typed. Cheap; never syncs. */
  /** `expected` is the stored description the words were typed over: only that may be replaced at the next launch. */
  stashDraft: (taskId: string, description: RichDoc, expected: RichDoc) => invoke<void>('stash_draft', { taskId, description, expected }),
  clearDraft: (taskId: string) => invoke<void>('clear_draft', { taskId }),
  /** The words of an edit whose task no longer exists: a notice shows them until it is dismissed. */
  keepUnsavedWords: (taskId: string, name: string, newName: string | null, description: RichDoc | null) => invoke<Snapshot>('keep_unsaved_words', { taskId, name, newName, description }),
  setSetupStep: (step: number) => invoke<Snapshot>('set_setup_step', { step }),
  finishSetup: () => invoke<Snapshot>('finish_setup'),
  /** The page has painted: the native window may be shown. Errors are ignored by the caller. */
  windowReady: () => invoke<void>('window_ready'),

  // Who may change the data (one computer at a time, best effort). While another computer holds the lease, every
  // command that changes shared data fails with the `read_only` code.
  /** Reads the folders afresh to say who holds the lease and which running tasks a take over would close. */
  leasePreviewTakeOver: () => invoke<TakeOverPreview>('lease_preview_take_over'),
  /** Reads again first and answers `changed` when the holder is no longer the one in `expected`, so nothing is taken over blind. */
  leaseTakeOver: (expected: TakeOverExpected, mode: TakeOverMode) => invoke<TakeOverResult>('lease_take_over', { expected, mode }),
  /** Gives the lease up now, so another computer can change data without taking over. */
  leaseRelease: () => invoke<Snapshot>('lease_release'),
  /** Closes a task another computer left running, at the last moment that computer is known to have been running. The backend refuses while that computer may still be running it. */
  settleLostSegment: (segmentId: string, reason: string) => invoke<Snapshot>('settle_lost_segment', { segmentId, reason }),
  // Saved versions in the sync folders.
  /** `extraRoot` also looks in a folder that is no longer connected. A folder that can't be read is reported in `errors`, and the others are still listed. */
  listVersions: (extraRoot?: string) => invoke<VersionList>('list_versions', extraRoot === undefined ? {} : { extraRoot }),
  /** The plain-text record of what changed in a version. Rejects when this copy can't be read here, such as one that is still syncing. */
  readVersionChanges: (root: string, name: string) => invoke<string>('read_version_changes', { root, name }),
  saveVersionNow: () => invoke<Snapshot>('save_version_now'),
  previewRestoreVersion: (root: string, name: string) => invoke<RestorePreview>('preview_restore_version', { root, name }),
  /** Replaces the data on every computer that syncs with these folders. A copy of today's data is saved first. */
  restoreVersion: (root: string, name: string) => invoke<Snapshot>('restore_version', { root, name }),
  /** The user's answer for a folder whose data was restored while this computer has data from before it (`sync.joinPending`). */
  resolveJoin: (root: string, choice: JoinChoice) => invoke<Snapshot>('resolve_join', { root, choice }),
  // Start with Windows, as Windows reports it. `getAutostart` and `setAutostart` stay for the setup wizard.
  getAutostartInfo: () => invoke<AutostartInfo>('get_autostart_info'),
  openStartupSettings: () => invoke<void>('open_startup_settings'),
};

export interface HideNoticePayload {
  running: boolean;
  taskName: string | null;
}

export const events = {
  onStateChanged: (handler: () => void): Promise<UnlistenFn> => listen('state-changed', () => handler()),
  onFirstHide: (handler: (p: HideNoticePayload) => void): Promise<UnlistenFn> =>
    listen<HideNoticePayload>('first-hide-notice', (e) => handler(e.payload)),
  /** The tray asked to resume on a cold launch: open the form, start nothing. */
  onColdResume: (handler: (taskId: string) => void): Promise<UnlistenFn> =>
    listen<{ taskId: string }>('cold-resume', (e) => handler(e.payload.taskId)),
  /** Copy progress while a sync folder is being changed. */
  onSyncMoveProgress: (handler: (p: MoveProgress) => void): Promise<UnlistenFn> => listen<MoveProgress>('sync-move-progress', (e) => handler(e.payload)),
  /** The window is hiding or the app is quitting: save any edit in progress now. */
  onFlushEdits: (handler: () => void): Promise<UnlistenFn> => listen('flush-edits', () => handler()),
  /** The window went to the tray. The backend goes on working. */
  onWindowHidden: (handler: () => void): Promise<UnlistenFn> => listen('window-hidden', () => handler()),
  /** The window came back from the tray. */
  onWindowShown: (handler: () => void): Promise<UnlistenFn> => listen('window-shown', () => handler()),
};
