import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  RecordDetail as RecordDetailData,
  RecordingSnapshot,
} from '@/../shared/types/record';
import RecordDetail, { safeRecordExportBaseName } from './RecordDetail';

const mocks = vi.hoisted(() => ({
  account: vi.fn(),
  cloudJob: vi.fn(),
  cancelJob: vi.fn(),
  consent: true,
  updateConfig: vi.fn(),
  toastInfo: vi.fn(),
  recordAddMark: vi.fn(),
  recordAddNote: vi.fn(),
  recordGet: vi.fn(),
  recordSpeechProjection: vi.fn(),
  recordTranscript: vi.fn(),
  recordDiarization: vi.fn(),
  recordReassignSegmentSpeaker: vi.fn(),
  recordTimeline: vi.fn(),
  recordingSnapshot: vi.fn(),
  recordingStop: vi.fn(),
  recordingSetSourceEnabled: vi.fn(),
  recordStartTranscription: vi.fn(),
  copyPlainText: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  eventListeners: new Map<
    string,
    (event: { payload: Record<string, unknown> }) => void
  >(),
}));

vi.mock('@/api/recording', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/recording')>();
  return {
    ...actual,
    recordAddMark: mocks.recordAddMark,
    recordAddNote: mocks.recordAddNote,
    recordSpeechProjection: mocks.recordSpeechProjection,
    recordReassignSegmentSpeaker: mocks.recordReassignSegmentSpeaker,
    recordTimeline: mocks.recordTimeline,
    recordingSnapshot: mocks.recordingSnapshot,
    recordingStop: mocks.recordingStop,
    recordingSetSourceEnabled: mocks.recordingSetSourceEnabled,
    recordStartTranscription: mocks.recordStartTranscription,
    recordCancelTranscription: mocks.cancelJob,
    recordCloudJob: mocks.cloudJob,
  };
});

vi.mock('@/api/taskCenter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/taskCenter')>();
  return { ...actual, recordGet: mocks.recordGet };
});

vi.mock('@/components/Toast', () => ({
  useToast: () => ({
    info: mocks.toastInfo,
    success: mocks.toastSuccess,
    error: mocks.toastError,
  }),
}));

vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({ config: { cloudSpeechUploadConsent: mocks.consent }, projects: [], updateConfig: mocks.updateConfig }),
}));

vi.mock('@/config/services/hubAccountService', () => ({ getHubAccountStatus: mocks.account }));

vi.mock('@/utils/clipboard', () => ({
  copyPlainText: mocks.copyPlainText,
}));

vi.mock('@/analytics', () => ({
  hashPrivateIdentity: vi.fn(async () => 'record-hash'),
  track: vi.fn(),
}));

vi.mock('@/utils/tauriListen', () => ({
  listenWithCleanup: vi.fn(
    async (
      event: string,
      handler: (event: { payload: Record<string, unknown> }) => void,
      signal: AbortSignal,
    ) => {
      mocks.eventListeners.set(event, handler);
      signal.addEventListener(
        'abort',
        () => {
          if (mocks.eventListeners.get(event) === handler) {
            mocks.eventListeners.delete(event);
          }
        },
        { once: true },
      );
      return { unlisten: vi.fn(), isRegistered: () => true };
    },
  ),
}));

vi.mock('react-virtuoso', () => ({
  Virtuoso: ({
    data,
    itemContent,
  }: {
    data: Array<Record<string, unknown>>;
    itemContent: (
      index: number,
      item: Record<string, unknown>,
    ) => React.ReactNode;
  }) => {
    const isTranscript = 'segmentId' in (data[0] ?? {});
    return (
      <div
        data-testid={isTranscript ? 'transcript-virtuoso' : 'timeline-virtuoso'}
        data-count={data.length}
      >
        {data.slice(0, 2).map((item, index) => (
          <div
            key={String(item.segmentId ?? item.noteId ?? item.markId ?? index)}
          >
            {itemContent(index, item)}
          </div>
        ))}
      </div>
    );
  },
}));

const SNAPSHOT: RecordingSnapshot = {
  recordId: 'record-note',
  revision: 2,
  generation: 1,
  captureStatus: 'recording',
  startedAtWallTime: 1_700_000_000_000,
  mediaDurationMs: 10_000,
  pausedWallMs: 0,
  sources: [
    {
      track: 'microphone',
      label: 'Default microphone',
      format: { channels: 1, sampleRate: 48_000 },
    },
  ],
  sourceActivity: [{ track: 'microphone', levelPercent: 37, enabled: true }],
  warnings: [],
};

const RECORD: RecordDetailData = {
  id: SNAPSHOT.recordId,
  kind: 'audio',
  title: 'Meeting',
  tags: [],
  createdAt: SNAPSHOT.startedAtWallTime,
  updatedAt: SNAPSHOT.startedAtWallTime,
  archived: false,
  convertedTaskIds: [],
  revision: SNAPSHOT.revision,
  audio: {
    mediaDurationMs: SNAPSHOT.mediaDurationMs,
    captureStatus: 'recording',
    transcriptionStatus: 'live',
    diarizationStatus: 'not_applicable',
    tracks: ['microphone'],
    sizeBytes: 0,
  },
  artifacts: [],
};

describe('RecordDetail note input', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.eventListeners.clear();
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    HTMLElement.prototype.scrollTo = vi.fn();
    mocks.recordGet.mockResolvedValue(RECORD);
    mocks.recordSpeechProjection.mockImplementation(async () => ({
      transcript: await mocks.recordTranscript(), diarization: await mocks.recordDiarization(),
    }));
    mocks.recordTranscript.mockResolvedValue(null);
    mocks.recordDiarization.mockResolvedValue(null);
    mocks.recordTimeline.mockResolvedValue({
      recordId: RECORD.id,
      revision: 0,
      items: [],
    });
    mocks.recordingSnapshot.mockResolvedValue(SNAPSHOT);
    mocks.recordingStop.mockResolvedValue({
      ...SNAPSHOT,
      revision: SNAPSHOT.revision + 1,
      captureStatus: 'ready',
      sourceActivity: [],
    });
    mocks.recordingSetSourceEnabled.mockImplementation(
      async (
        _snapshot: RecordingSnapshot,
        track: string,
        enabled: boolean,
      ) => ({
        ...SNAPSHOT,
        sourceActivity: SNAPSHOT.sourceActivity.map((source) =>
          source.track === track ? { ...source, enabled } : source,
        ),
      }),
    );
    mocks.recordStartTranscription.mockResolvedValue(undefined);
    mocks.account.mockResolvedValue({ state: 'signedIn' });
    mocks.cloudJob.mockResolvedValue(null);
    mocks.consent = true;
    mocks.updateConfig.mockResolvedValue(undefined);
    mocks.copyPlainText.mockResolvedValue(undefined);
    mocks.recordAddNote.mockResolvedValue({
      recordId: RECORD.id,
      revision: 1,
      items: [],
    });
    mocks.recordAddMark.mockResolvedValue({
      recordId: RECORD.id,
      revision: 1,
      items: [],
    });
  });

  it.each(['recording', 'paused', 'ready'] as const)(
    'uses media surface roles throughout %s controls', async (captureStatus) => {
      mocks.recordGet.mockResolvedValue({ ...RECORD, audio: { ...RECORD.audio!, captureStatus } });
      mocks.recordingSnapshot.mockResolvedValue(captureStatus === 'ready' ? null : { ...SNAPSHOT, captureStatus });
      render(<RecordDetail recordId={RECORD.id} isActive />);
      const content = await screen.findByTestId(captureStatus === 'ready'
        ? 'recording-playback-timeline' : 'recording-media-duration');
      const controls = content.closest('section')!;
      expect(controls).toHaveClass('bg-[var(--media-control-bg)]', 'text-[var(--media-control-text)]');
      const classes = Array.from(controls.querySelectorAll('[class]'))
        .map(element => element.getAttribute('class')).join(' ');
      expect(classes).not.toMatch(/var\(--(?:paper|ink)(?:\)|-)/);
      if (captureStatus !== 'ready') {
        const stop = screen.getByRole('button', { name: /停止并保存|Stop and save/i });
        expect(stop).toHaveClass('bg-[var(--media-stop-bg)]', 'text-[var(--media-stop-text)]');
        expect(stop.querySelector('svg')).toHaveClass('fill-current');
      }
    },
  );

  it('does not submit IME composition or Shift+Enter, then submits plain Enter', async () => {
    render(
      <RecordDetail
        recordId={RECORD.id}
        isActive={false}
        initialRecordingSnapshot={SNAPSHOT}
      />,
    );

    const input = await screen.findByPlaceholderText(/记下此刻|Note the/);
    fireEvent.change(input, { target: { value: '讨论结论' } });

    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(mocks.recordAddNote).not.toHaveBeenCalled();

    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(mocks.recordAddNote).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(mocks.recordAddNote).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    expect(mocks.recordAddNote).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(mocks.recordAddNote).toHaveBeenCalledOnce());
    expect(mocks.recordAddNote.mock.calls[0][0].text).toBe('讨论结论');
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
  });

  it('uses the inline timeline as mark feedback without a success toast', async () => {
    mocks.recordAddMark.mockResolvedValueOnce({
      recordId: RECORD.id,
      revision: 1,
      items: [
        {
          type: 'mark',
          markId: 'mark-inline-feedback',
          mediaMs: 3_000,
          wallTime: SNAPSHOT.startedAtWallTime + 3_000,
        },
      ],
    });
    render(
      <RecordDetail
        recordId={RECORD.id}
        isActive={false}
        initialRecordingSnapshot={SNAPSHOT}
      />,
    );

    fireEvent.click(
      await screen.findByRole('button', {
        name: /标记重点|Mark highlight/i,
      }),
    );

    await waitFor(() => expect(mocks.recordAddMark).toHaveBeenCalledOnce());
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
  });

  it('deduplicates repeated Enter and preserves text typed while the save is pending', async () => {
    let resolveSave!: (value: {
      recordId: string;
      revision: number;
      items: [];
    }) => void;
    mocks.recordAddNote.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSave = resolve;
      }),
    );
    render(
      <RecordDetail
        recordId={RECORD.id}
        isActive={false}
        initialRecordingSnapshot={SNAPSHOT}
      />,
    );

    const input = await screen.findByPlaceholderText(/记下此刻|Note the/);
    fireEvent.change(input, { target: { value: '第一条' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(mocks.recordAddNote).toHaveBeenCalledOnce();

    fireEvent.change(input, { target: { value: '保存期间的新草稿' } });
    await act(async () => {
      resolveSave({ recordId: RECORD.id, revision: 1, items: [] });
    });
    expect(input).toHaveValue('保存期间的新草稿');
  });

  it('keeps the note composer focused after Enter saves a note', async () => {
    mocks.recordAddNote.mockResolvedValueOnce({
      recordId: RECORD.id,
      revision: 3,
      items: [
        {
          type: 'note',
          seq: 1,
          noteId: 'saved-note',
          anchorMediaMs: 10_000,
          startedAtWallTime: SNAPSHOT.startedAtWallTime,
          submittedAtWallTime: SNAPSHOT.startedAtWallTime + 1_000,
          text: '连续记录',
        },
      ],
    });
    render(
      <RecordDetail
        recordId={RECORD.id}
        isActive={false}
        initialRecordingSnapshot={SNAPSHOT}
      />,
    );

    const input = await screen.findByPlaceholderText(/记下此刻|Note the/);
    input.focus();
    fireEvent.change(input, { target: { value: '连续记录' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => expect(input).toHaveValue(''));
    await waitFor(() => expect(input).toHaveFocus());
  });

  it('keeps active recording controls available when an optional projection fails', async () => {
    mocks.recordTranscript.mockRejectedValueOnce(
      new Error('projection unavailable'),
    );
    render(
      <RecordDetail
        recordId={RECORD.id}
        isActive
        initialRecordingSnapshot={SNAPSHOT}
      />,
    );

    expect(
      await screen.findByRole('button', { name: /停止并保存|Stop and save/i }),
    ).toBeEnabled();
    expect(
      await screen.findByText(/projection unavailable/),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /重试|Retry/i })).toBeEnabled();
  });

  it('does not let an older snapshot request overwrite a newer lifecycle projection', async () => {
    let resolveSnapshot!: (value: RecordingSnapshot) => void;
    mocks.recordingSnapshot.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSnapshot = resolve;
      }),
    );
    const newest = {
      ...SNAPSHOT,
      revision: 8,
      generation: 3,
      mediaDurationMs: 18_000,
    };
    render(
      <RecordDetail
        recordId={RECORD.id}
        isActive
        initialRecordingSnapshot={newest}
      />,
    );

    expect(
      await screen.findByTestId('recording-media-duration'),
    ).toHaveTextContent('00:18');
    await act(async () => {
      resolveSnapshot({
        ...SNAPSHOT,
        revision: 2,
        generation: 1,
        mediaDurationMs: 2_000,
      });
    });
    expect(screen.getByTestId('recording-media-duration')).toHaveTextContent(
      '00:18',
    );
  });

  it('routes long transcripts through the existing virtual list', async () => {
    mocks.recordTranscript.mockResolvedValue({
      schemaVersion: 1,
      recordId: RECORD.id,
      projectionRevision: 1,
      state: 'ready',
      sampleRate: 16_000,
      provenance: {
        provider: 'sherpa-onnx',
        modelPackRevision: 'test',
        onnxRuntimeVersion: 'test',
      },
      segments: Array.from({ length: 100 }, (_, index) => ({
        segmentId: `segment-${index}`,
        track: 'microphone',
        startSample: index * 16_000,
        endSample: (index + 1) * 16_000,
        text: `segment ${index}`,
        revision: index + 1,
      })),
    });

    render(
      <RecordDetail
        recordId={RECORD.id}
        isActive={false}
        initialRecordingSnapshot={SNAPSHOT}
      />,
    );

    expect(await screen.findByTestId('transcript-virtuoso')).toHaveAttribute(
      'data-count',
      '100',
    );
    expect(screen.getByText('segment 0')).toBeInTheDocument();
    expect(screen.queryByText('segment 99')).not.toBeInTheDocument();
  });

  it('registers the current note draft so app lifecycle owners can save it before exit', async () => {
    let submitPendingNote: (() => Promise<boolean>) | undefined;
    render(
      <RecordDetail
        recordId={RECORD.id}
        isActive={false}
        initialRecordingSnapshot={SNAPSHOT}
        registerPendingNoteSubmitter={(_recordId, submit) => {
          submitPendingNote = submit;
          return () => {
            submitPendingNote = undefined;
          };
        }}
      />,
    );

    const input = await screen.findByPlaceholderText(/记下此刻|Note the/);
    fireEvent.change(input, { target: { value: '退出前保存' } });
    await waitFor(() => expect(submitPendingNote).toBeTypeOf('function'));

    await act(async () => {
      expect(await submitPendingNote?.()).toBe(true);
    });
    expect(mocks.recordAddNote.mock.calls[0][0].text).toBe('退出前保存');
  });

  it('drains a newer draft before the app lifecycle closes the recording', async () => {
    let resolveFirst!: (value: {
      recordId: string;
      revision: number;
      items: [];
    }) => void;
    let flushPendingNote: (() => Promise<boolean>) | undefined;
    mocks.recordAddNote.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveFirst = resolve;
      }),
    );
    render(
      <RecordDetail
        recordId={RECORD.id}
        isActive={false}
        initialRecordingSnapshot={SNAPSHOT}
        registerPendingNoteSubmitter={(_recordId, submit) => {
          flushPendingNote = submit;
          return () => undefined;
        }}
      />,
    );

    const input = await screen.findByPlaceholderText(/记下此刻|Note the/);
    fireEvent.change(input, { target: { value: '第一条' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.change(input, { target: { value: '关闭前的新草稿' } });

    let flushResult: boolean | undefined;
    await act(async () => {
      const flushing = flushPendingNote?.().then((value) => {
        flushResult = value;
      });
      resolveFirst({ recordId: RECORD.id, revision: 1, items: [] });
      await flushing;
    });

    expect(flushResult).toBe(true);
    expect(mocks.recordAddNote).toHaveBeenCalledTimes(2);
    expect(mocks.recordAddNote.mock.calls[1][0].text).toBe('关闭前的新草稿');
    expect(input).toHaveValue('');
  });

  it('renders the authoritative capture activity without a flashing percentage label', async () => {
    render(
      <RecordDetail
        recordId={RECORD.id}
        isActive={false}
        initialRecordingSnapshot={SNAPSHOT}
      />,
    );

    expect(
      await screen.findByRole('button', {
        name: /麦克风.*录入中|Microphone.*included/i,
      }),
    ).toBeInTheDocument();
    expect(screen.queryByText('37%')).not.toBeInTheDocument();
  });

  it('stacks microphone and system activity as two live meter rows', async () => {
    const dualSourceSnapshot: RecordingSnapshot = {
      ...SNAPSHOT,
      sources: [
        ...SNAPSHOT.sources,
        {
          track: 'system',
          label: 'System audio',
          format: { channels: 2, sampleRate: 48_000 },
        },
      ],
      sourceActivity: [
        ...SNAPSHOT.sourceActivity,
        { track: 'system', levelPercent: 52, enabled: true },
      ],
    };
    mocks.recordingSnapshot.mockResolvedValue(dualSourceSnapshot);

    render(
      <RecordDetail
        recordId={RECORD.id}
        isActive={false}
        initialRecordingSnapshot={dualSourceSnapshot}
      />,
    );

    const meters = await screen.findByTestId('recording-source-meters');
    expect(meters).toHaveClass('flex-col');
    expect(
      meters.querySelectorAll('[data-testid="recording-source-meter"]'),
    ).toHaveLength(2);
  });

  it('lets the user stop and restore one source without pausing the recording', async () => {
    render(
      <RecordDetail
        recordId={RECORD.id}
        isActive={false}
        initialRecordingSnapshot={SNAPSHOT}
      />,
    );

    fireEvent.click(
      await screen.findByRole('button', {
        name: /麦克风.*录入中|Microphone.*included/i,
      }),
    );

    await waitFor(() =>
      expect(mocks.recordingSetSourceEnabled).toHaveBeenCalledWith(
        expect.objectContaining({ recordId: RECORD.id }),
        'microphone',
        false,
      ),
    );
  });

  it('keeps saved segments readable after a historical live transcription failed', async () => {
    mocks.recordGet.mockResolvedValue({
      ...RECORD,
      audio: {
        ...RECORD.audio!,
        transcriptionStatus: 'failed',
      },
    });
    mocks.recordTranscript.mockResolvedValue({
      schemaVersion: 1,
      recordId: RECORD.id,
      projectionRevision: 1,
      state: 'failed',
      sampleRate: 16_000,
      provenance: {
        provider: 'sherpa-onnx',
        modelPackRevision: 'test',
        onnxRuntimeVersion: 'test',
      },
      segments: [
        {
          segmentId: 'stable-before-failure',
          track: 'microphone',
          startSample: 0,
          endSample: 8_000,
          text: '已经稳定转写的内容',
          revision: 1,
        },
      ],
    });

    render(
      <RecordDetail
        recordId={RECORD.id}
        isActive
        initialRecordingSnapshot={SNAPSHOT}
      />,
    );

    expect(await screen.findByText('已经稳定转写的内容')).toBeInTheDocument();
    expect(screen.queryByText(/停止后会自动重新处理|processed again after you stop/i)).toBeNull();
  });

  it.each(['first-upload', 'already-approved', 'signed-out'])(
    'checks upload authorization after saving a recording (%s)',
    async scenario => {
      mocks.consent = scenario === 'already-approved';
      mocks.account.mockResolvedValue({ state: scenario === 'signed-out' ? 'signedOut' : 'signedIn' });
      render(<RecordDetail recordId={RECORD.id} isActive initialRecordingSnapshot={SNAPSHOT} />);
      fireEvent.click(await screen.findByRole('button', { name: /停止并保存|Stop and save/i }));
      await waitFor(() => expect(mocks.recordingStop).toHaveBeenCalledOnce());
      await waitFor(() => expect(mocks.account).toHaveBeenCalled());
      const confirmation = { name: /允许上传并转写|Allow upload and transcribe/i };
      if (scenario === 'first-upload') expect(await screen.findByRole('button', confirmation)).toBeInTheDocument();
      else expect(screen.queryByRole('button', confirmation)).toBeNull();
      expect(mocks.recordStartTranscription).not.toHaveBeenCalled();
    },
  );

  it('keeps completed transcription failures recoverable after partial text exists', async () => {
    mocks.recordGet.mockResolvedValue({
      ...RECORD,
      audio: {
        ...RECORD.audio!,
        captureStatus: 'ready',
        transcriptionStatus: 'failed',
      },
    });
    mocks.recordingSnapshot.mockResolvedValue(null);
    mocks.recordTranscript.mockResolvedValue({
      schemaVersion: 1,
      recordId: RECORD.id,
      projectionRevision: 1,
      state: 'failed',
      sampleRate: 16_000,
      provenance: {
        provider: 'sherpa-onnx',
        modelPackRevision: 'test',
        onnxRuntimeVersion: 'test',
      },
      segments: [
        {
          segmentId: 'partial',
          track: 'microphone',
          startSample: 0,
          endSample: 8_000,
          text: '保留下来的部分',
          revision: 1,
        },
      ],
    });

    render(<RecordDetail recordId={RECORD.id} isActive />);

    fireEvent.click(
      await screen.findByRole('button', {
        name: /重新转录|Retry transcription/i,
      }),
    );
    await waitFor(() =>
      expect(mocks.recordStartTranscription).toHaveBeenCalledWith(RECORD.id),
    );
    expect(screen.getByText('保留下来的部分')).toBeInTheDocument();
  });

  it('virtualizes a large note timeline', async () => {
    mocks.recordTimeline.mockResolvedValue({
      recordId: RECORD.id,
      revision: 100,
      items: Array.from({ length: 100 }, (_, index) => ({
        type: 'mark' as const,
        markId: `mark-${index}`,
        mediaMs: index * 1_000,
        wallTime: SNAPSHOT.startedAtWallTime + index * 1_000,
      })),
    });

    render(
      <RecordDetail
        recordId={RECORD.id}
        isActive={false}
        initialRecordingSnapshot={SNAPSHOT}
      />,
    );

    expect(await screen.findByTestId('timeline-virtuoso')).toHaveAttribute(
      'data-count',
      '100',
    );
  });

  it('overlays timeline actions in one menu and keeps edit controls below the input', async () => {
    mocks.recordTimeline.mockResolvedValue({
      recordId: RECORD.id,
      revision: 1,
      items: [
        {
          type: 'note',
          seq: 1,
          noteId: 'editable-note',
          anchorMediaMs: 7_000,
          startedAtWallTime: SNAPSHOT.startedAtWallTime,
          submittedAtWallTime: SNAPSHOT.startedAtWallTime + 7_000,
          text: '需要编辑的现场笔记',
        },
      ],
    });

    render(
      <RecordDetail
        recordId={RECORD.id}
        isActive={false}
        initialRecordingSnapshot={SNAPSHOT}
      />,
    );

    const row = await screen.findByTestId(
      'recording-timeline-note-editable-note',
    );
    expect(row).toHaveClass('grid-cols-[48px_minmax(0,1fr)]');
    const menuTrigger = within(row).getByTitle(/更多操作|More actions/i);
    const actionOverlay = menuTrigger.closest('.absolute');
    expect(actionOverlay).toHaveClass(
      'right-0',
      'bg-gradient-to-r',
      'opacity-0',
    );

    fireEvent.click(menuTrigger);
    expect(
      await screen.findByRole('button', { name: /删除笔记|Delete note/i }),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole('button', { name: /编辑笔记|Edit note/i }),
    );

    const editor = await screen.findByRole('textbox', {
      name: /编辑笔记|Edit note/i,
    });
    const editorSurface = editor.parentElement;
    expect(editorSurface).toHaveClass('border', 'bg-transparent');
    expect(editorSurface).toContainElement(
      screen.getByRole('button', {
        name: /保存笔记修改|Save note changes/i,
      }),
    );
    expect(editorSurface).toContainElement(
      screen.getByRole('button', {
        name: /取消笔记修改|Cancel note changes/i,
      }),
    );
  });

  it('keeps the completed playback timeline inside one dedicated progress control', async () => {
    mocks.recordGet.mockResolvedValue({
      ...RECORD,
      audio: {
        ...RECORD.audio!,
        captureStatus: 'ready',
        transcriptionStatus: 'ready',
        mediaDurationMs: 31_000,
        tracks: ['microphone', 'system'],
      },
    });
    mocks.recordingSnapshot.mockResolvedValue(null);

    render(<RecordDetail recordId={RECORD.id} isActive />);

    expect(
      await screen.findByTestId('recording-playback-progress'),
    ).toBeInTheDocument();
    expect(screen.getByLabelText(/音量|Volume/)).toHaveAttribute(
      'type',
      'range',
    );
    const playbackTimeline = screen.getByTestId('recording-playback-timeline');
    expect(playbackTimeline).toHaveClass('flex-col');
    const playbackTime = within(playbackTimeline).getByText('00:00 / 00:31');
    expect(playbackTime).toHaveClass('text-center');
    const playbackTools = screen.getByTestId('recording-playback-tools');
    expect(playbackTools).toHaveClass('flex-col');
    expect(playbackTools).toContainElement(
      screen.getByRole('button', { name: /音轨|Tracks/i }),
    );
    expect(playbackTools).toContainElement(
      screen.getByLabelText(/音量|Volume/),
    );
  });

  it('does not attach playback media while capture still owns the audio artifacts', async () => {
    render(
      <RecordDetail
        recordId={RECORD.id}
        isActive
        initialRecordingSnapshot={SNAPSHOT}
      />,
    );

    expect(
      await screen.findByRole('button', { name: /停止并保存|Stop and save/i }),
    ).toBeEnabled();
    expect(
      screen.queryByTestId('recording-primary-audio'),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId('recording-secondary-audio'),
    ).not.toBeInTheDocument();
  });

  it.each([
    { rowCount: 1, isActive: true },
    { rowCount: 100, isActive: true },
    { rowCount: 1, isActive: false },
  ])('hands seeks to playback only in the active tab ($rowCount rows, active=$isActive)', async ({ rowCount, isActive }) => {
    mocks.recordGet.mockResolvedValue({
      ...RECORD,
      audio: {
        ...RECORD.audio!,
        captureStatus: 'ready',
        transcriptionStatus: 'ready',
        mediaDurationMs: 31_000,
      },
    });
    mocks.recordingSnapshot.mockResolvedValue(null);
    mocks.recordTimeline.mockResolvedValue({
      recordId: RECORD.id,
      revision: 2,
      items: [
        {
          type: 'note',
          seq: 1,
          noteId: 'timeline-note',
          anchorMediaMs: 2_000,
          startedAtWallTime: SNAPSHOT.startedAtWallTime,
          submittedAtWallTime: SNAPSHOT.startedAtWallTime + 2_000,
          text: '时间轴笔记',
        },
        {
          type: 'mark',
          markId: 'timeline-mark',
          mediaMs: 3_000,
          wallTime: SNAPSHOT.startedAtWallTime + 3_000,
        },
      ],
    });
    mocks.recordTranscript.mockResolvedValue({
      schemaVersion: 1,
      recordId: RECORD.id,
      projectionRevision: 1,
      state: 'recording_final',
      sampleRate: 16_000,
      provenance: {
        provider: 'sherpa-onnx',
        modelPackRevision: 'test',
        onnxRuntimeVersion: 'test',
      },
      segments: Array.from({ length: rowCount }, (_, index) => ({
        segmentId: `focus-target-${index}`,
        track: 'microphone',
        startSample: 16_000,
        endSample: 24_000,
        text: index === 0 ? '需要定位的内容' : `其它内容 ${index}`,
        revision: 1,
      })),
    });

    render(<RecordDetail recordId={RECORD.id} isActive={isActive} />);

    const transcriptText = await screen.findByRole('button', {
      name: '需要定位的内容',
    });
    expect(
      screen.queryByRole('button', {
        name: /转写.*00:01|Transcript.*00:01/i,
      }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', {
        name: /笔记位置|Note at|重点位置|Highlight at/i,
      }),
    ).not.toBeInTheDocument();

    const previousFocus = document.activeElement;
    fireEvent.click(transcriptText);
    const play = screen.getByRole('button', { name: /^(播放|Play)$/ });
    expect(document.activeElement).toBe(isActive ? play : previousFocus);
    expect(transcriptText.closest('article')).not.toHaveFocus();
    fireEvent.click(within(transcriptText.closest('article')!).getByRole('button', { name: '00:01' }));
    expect(document.activeElement).toBe(isActive ? play : previousFocus);
    for (const key of ['note-timeline-note', 'mark-timeline-mark']) {
      const row = screen.getByTestId(`recording-timeline-${key}`);
      fireEvent.click(within(row).getByRole('button', { name: /跳转|Seek/i }));
      expect(document.activeElement).toBe(isActive ? play : previousFocus);
    }
    fireEvent.click(screen.getByRole('button', { name: '时间轴笔记' }));
    expect(document.activeElement).toBe(isActive ? play : previousFocus);
  });

  it('defaults dual physical tracks to real mixed playback with single-track choices', async () => {
    mocks.recordGet.mockResolvedValue({
      ...RECORD,
      audio: {
        ...RECORD.audio!,
        captureStatus: 'ready',
        transcriptionStatus: 'ready',
        mediaDurationMs: 31_000,
        tracks: ['microphone', 'system'],
      },
    });
    mocks.recordingSnapshot.mockResolvedValue(null);

    render(<RecordDetail recordId={RECORD.id} isActive />);

    expect(
      await screen.findByRole('button', { name: /音轨|Tracks/i }),
    ).toHaveTextContent(/混合|Mixed/i);
    expect(screen.getByTestId('recording-primary-audio')).toHaveAttribute(
      'src',
      expect.stringContaining('/microphone.opus'),
    );
    expect(screen.getByTestId('recording-secondary-audio')).toHaveAttribute(
      'src',
      expect.stringContaining('/system.opus'),
    );
  });

  it('keeps a pending seek position when switching tracks before metadata loads', async () => {
    mocks.recordGet.mockResolvedValue({
      ...RECORD,
      audio: {
        ...RECORD.audio!,
        captureStatus: 'ready',
        transcriptionStatus: 'ready',
        mediaDurationMs: 31_000,
        tracks: ['microphone', 'system'],
      },
    });
    mocks.recordingSnapshot.mockResolvedValue(null);

    render(
      <RecordDetail
        recordId={RECORD.id}
        isActive
        seekMediaMs={9_000}
        seekNonce={1}
      />,
    );

    fireEvent.click(
      await screen.findByRole('button', { name: /音轨|Tracks/i }),
    );
    fireEvent.click(
      await screen.findByRole('button', { name: /系统声音|System audio/i }),
    );
    const primaryAudio = screen.getByTestId(
      'recording-primary-audio',
    ) as HTMLAudioElement;
    Object.defineProperty(primaryAudio, 'readyState', { configurable: true, value: HTMLMediaElement.HAVE_METADATA });
    fireEvent.loadedMetadata(primaryAudio);

    expect(primaryAudio.currentTime).toBe(9);
  });

  it('does not reuse a stale pending seek after switching to a track with the same primary URL', async () => {
    mocks.recordGet.mockResolvedValue({
      ...RECORD,
      audio: {
        ...RECORD.audio!,
        captureStatus: 'ready',
        transcriptionStatus: 'ready',
        mediaDurationMs: 31_000,
        tracks: ['microphone', 'system'],
      },
    });
    mocks.recordingSnapshot.mockResolvedValue(null);

    render(<RecordDetail recordId={RECORD.id} isActive />);

    const primaryAudio = (await screen.findByTestId(
      'recording-primary-audio',
    )) as HTMLAudioElement;
    Object.defineProperty(primaryAudio, 'readyState', {
      configurable: true,
      value: HTMLMediaElement.HAVE_METADATA,
    });
    primaryAudio.currentTime = 4;

    fireEvent.click(screen.getByRole('button', { name: /音轨|Tracks/i }));
    fireEvent.click(
      await screen.findByRole('button', { name: /麦克风|Microphone/i }),
    );
    primaryAudio.currentTime = 7;

    fireEvent.click(screen.getByRole('button', { name: /音轨|Tracks/i }));
    fireEvent.click(
      await screen.findByRole('button', { name: /系统声音|System audio/i }),
    );
    fireEvent.loadedMetadata(primaryAudio);

    expect(primaryAudio.currentTime).toBe(7);
  });

  it('keeps the speaker badge and transcript text on the same first line', async () => {
    mocks.recordGet.mockResolvedValue({
      ...RECORD,
      audio: {
        ...RECORD.audio!,
        tracks: ['microphone', 'system'],
      },
    });
    mocks.recordTranscript.mockResolvedValue({
      schemaVersion: 1,
      recordId: RECORD.id,
      projectionRevision: 1,
      state: 'ready',
      sampleRate: 16_000,
      provenance: {
        provider: 'sherpa-onnx',
        modelPackRevision: 'test',
        onnxRuntimeVersion: 'test',
      },
      segments: [
        {
          segmentId: 'inline-speaker',
          track: 'microphone',
          startSample: 0,
          endSample: 16_000,
          text: '今天怎么样。',
          revision: 1,
        },
      ],
    });

    render(
      <RecordDetail
        recordId={RECORD.id}
        isActive={false}
        initialRecordingSnapshot={SNAPSHOT}
      />,
    );

    const line = await screen.findByTestId('transcript-speaker-line');
    expect(line).toHaveTextContent(/(?:未确定|Unknown speaker).*今天怎么样。/i);
    expect(line).not.toHaveTextContent('我');
    expect(line.textContent).not.toMatch(/\[Speaker A\]/i);
    expect(line).toHaveClass('flex');
    const article = line.closest('article');
    expect(article).toHaveClass(
      'grid-cols-[52px_minmax(0,1fr)]',
      'items-start',
    );
    expect(within(article!).getByText('00:00')).toHaveClass(
      'self-start',
      'pt-1',
    );
  });

  it('uses authoritative unknown/multiple labels and allows manual reassignment without changing paragraphs', async () => {
    const provenance = { provider: 'local', modelPackRevision: 'test', onnxRuntimeVersion: 'test' };
    const texts = ['No evidence here.', 'Two voices in this paragraph.', 'A known speaker.'];
    mocks.recordTranscript.mockResolvedValue({
      schemaVersion: 1, recordId: RECORD.id, projectionRevision: 1, state: 'ready', sampleRate: 16_000, provenance,
      segments: texts.map((text, index) => ({ segmentId: `segment-${index}`, track: 'microphone', startSample: index * 16_000, endSample: (index + 1) * 16_000, text, revision: 1 })),
    });
    const projection = {
      schemaVersion: 1, recordId: RECORD.id, projectionRevision: 1, sampleRate: 16_000, provenance,
      // UI must consume RecordStore's attribution, not independently infer A from these turns.
      turns: [{ startSample: 0, endSample: 48_000, globalSpeaker: 0 }],
      overrideRevision: 0, speakers: [{ speakerId: 0, customName: 'Alice', mergedInto: null }, { speakerId: 1, customName: 'Bob', mergedInto: null }],
      segmentSpeakerOverrides: {}, conflicts: [],
      segmentSpeakerAttributions: { 'segment-0': { kind: 'unknown' }, 'segment-1': { kind: 'multiple' }, 'segment-2': { kind: 'single', speakerId: 1 } },
    };
    mocks.recordDiarization.mockResolvedValue(projection);
    mocks.recordReassignSegmentSpeaker.mockImplementation(async () => {
      const next = { ...projection, overrideRevision: 1, segmentSpeakerAttributions: { ...projection.segmentSpeakerAttributions, 'segment-1': { kind: 'single', speakerId: 0 } } };
      mocks.recordDiarization.mockResolvedValue(next);
      return next;
    });
    render(<RecordDetail recordId={RECORD.id} isActive={false} initialRecordingSnapshot={SNAPSHOT} />);
    const lines = await screen.findAllByTestId('transcript-speaker-line');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toHaveTextContent(/未确定|Unknown speaker/);
    expect(lines[1]).toHaveTextContent(/多位说话人|Multiple speakers/);
    expect(lines[2]).toHaveTextContent('Bob');
    fireEvent.click(within(lines[1]).getByRole('button', { name: /Reassign|说话人/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Alice' }));
    await waitFor(() => expect(mocks.recordReassignSegmentSpeaker).toHaveBeenCalledWith(expect.objectContaining({ recordId: RECORD.id, segmentId: 'segment-1', speakerId: 0, expectedOverrideRevision: 0 })));
    await waitFor(() => expect(lines[1]).toHaveTextContent('Alice'));
    for (const text of texts) expect(screen.getByRole('button', { name: text })).toBeInTheDocument();
  });

  it('shows corrections needing confirmation even when the new revision has no speakers', async () => {
    mocks.recordGet.mockResolvedValue({
      ...RECORD, audio: { ...RECORD.audio, captureStatus: 'ready', transcriptionStatus: 'ready' },
    });
    mocks.recordingSnapshot.mockResolvedValue(null);
    mocks.recordTranscript.mockResolvedValue({
      schemaVersion: 2, recordId: RECORD.id, projectionRevision: 2, processingId: 'rerun',
      sampleRate: 16_000, state: 'recording_final', segments: [],
      provenance: { provider: 'hub', modelPackRevision: 'test', onnxRuntimeVersion: 'test' },
    });
    mocks.recordDiarization.mockResolvedValue({
      schemaVersion: 3, recordId: RECORD.id, projectionRevision: 2, processingId: 'rerun', sampleRate: 16_000,
      provenance: { provider: 'hub', modelPackRevision: 'test', onnxRuntimeVersion: 'test' },
      turns: [], overrideRevision: 1, speakers: [], segmentSpeakerOverrides: {},
      segmentSpeakerAttributions: {}, conflicts: [{ kind: 'rename', targetId: '0' }],
    });
    render(<RecordDetail recordId={RECORD.id} isActive />);
    await waitFor(() => expect(mocks.recordSpeechProjection).toHaveBeenCalled());
    expect(await screen.findByText(/1 speaker correction\(s\) need confirmation|1 项说话人纠错需要重新确认/)).toBeInTheDocument();
  });

  it('reconciles the final transcript after stop releases the capture owner', async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    const liveTranscript = {
      schemaVersion: 1,
      recordId: RECORD.id,
      projectionRevision: 2,
      state: 'finalizing',
      sampleRate: 16_000,
      provenance: {
        provider: 'local',
        modelPackRevision: 'test',
        onnxRuntimeVersion: 'test',
      },
      segments: [
        {
          segmentId: 'live-segment',
          track: 'microphone' as const,
          startSample: 0,
          endSample: 8_000,
          text: '实时草稿',
          revision: 1,
        },
      ],
    };
    const settlingRecord = {
      ...RECORD,
      revision: RECORD.revision + 1,
      audio: {
        ...RECORD.audio!,
        captureStatus: 'ready' as const,
        transcriptionStatus: 'queued' as const,
      },
    };
    const finalRecord = {
      ...settlingRecord,
      revision: settlingRecord.revision + 1,
      audio: {
        ...settlingRecord.audio,
        transcriptionStatus: 'ready' as const,
      },
    };
    const finalTranscript = {
      ...liveTranscript,
      projectionRevision: 1,
      state: 'recording_final',
      segments: [
        {
          segmentId: 'final-segment',
          track: 'mixed' as const,
          startSample: 0,
          endSample: 16_000,
          text: '最终转写',
          revision: 1,
        },
      ],
    };
    mocks.recordTranscript.mockResolvedValue(liveTranscript);
    mocks.recordingStop.mockImplementationOnce(async () => {
      mocks.recordGet.mockResolvedValue(settlingRecord);
      return {
        ...SNAPSHOT,
        revision: settlingRecord.revision,
        captureStatus: 'ready',
        sourceActivity: [],
      };
    });

    render(
      <RecordDetail
        recordId={RECORD.id}
        isActive
        initialRecordingSnapshot={SNAPSHOT}
      />,
    );

    expect(await screen.findByText('实时草稿')).toBeInTheDocument();
    await waitFor(() => {
      expect(mocks.eventListeners.has('record:changed')).toBe(true);
    });
    fireEvent.click(
      screen.getByRole('button', { name: /停止并保存|Stop and save/i }),
    );
    await waitFor(() => expect(mocks.recordTranscript).toHaveBeenCalledTimes(2));

    mocks.eventListeners.get('recording:changed')?.({
      payload: {
        sequence: 1,
        recordId: RECORD.id,
        revision: settlingRecord.revision,
        captureStatus: 'finalizing',
        snapshot: {
          ...SNAPSHOT,
          revision: settlingRecord.revision,
          captureStatus: 'finalizing',
        },
      },
    });

    mocks.recordGet.mockResolvedValue(finalRecord);
    mocks.recordTranscript.mockResolvedValue(finalTranscript);
    mocks.eventListeners.get('record:changed')?.({
      payload: {
        sequence: 2,
        id: RECORD.id,
        kind: 'upsert',
      },
    });

    expect(await screen.findByText('最终转写')).toBeInTheDocument();
    expect(screen.queryByText('实时草稿')).not.toBeInTheDocument();
  });

  it('keeps the status beside the title and note shortcuts inside one outline-only composer', async () => {
    render(
      <RecordDetail
        recordId={RECORD.id}
        isActive={false}
        initialRecordingSnapshot={SNAPSHOT}
      />,
    );

    const titleStatus = await screen.findByTestId('record-title-status');
    expect(titleStatus).toContainElement(
      within(titleStatus).getByRole('status'),
    );

    const composer = screen.getByTestId('recording-note-composer');
    expect(composer).toContainElement(
      screen.getByRole('button', { name: /标记重点|Mark highlight/i }),
    );
    expect(composer).toContainElement(
      screen.getByRole('button', { name: /添加笔记|Add note/i }),
    );
    expect(composer).toHaveClass('border', 'bg-transparent');
    expect(composer).not.toHaveClass('bg-[var(--paper-inset)]');
  });

  it('keeps the title in the left column and starts the notes panel at the top', async () => {
    render(
      <RecordDetail
        recordId={RECORD.id}
        isActive={false}
        initialRecordingSnapshot={SNAPSHOT}
      />,
    );

    const titleStatus = await screen.findByTestId('record-title-status');
    expect(titleStatus.closest('header')).toHaveClass(
      'col-start-1',
      'row-start-1',
    );
    expect(screen.getByTestId('record-notes-panel')).toHaveClass(
      'col-start-2',
      'row-start-1',
      'row-span-3',
    );
    expect(screen.getByLabelText(/记录标题|Record title/)).toHaveClass(
      'hover:bg-[var(--paper-inset)]',
      'focus:bg-[var(--paper-inset)]',
    );
  });

  it.each([
    { transcription: 'queued', diarization: 'queued', label: /等待转写|Waiting for transcription/ },
    { transcription: 'finalizing', diarization: 'queued', label: /正在整理完整文稿|Refining the full transcript/ },
    { transcription: 'finalizing', diarization: 'running', label: /正在识别说话人|Identifying speakers/ },
    { transcription: 'ready', diarization: 'running', label: /正在识别说话人|Identifying speakers/ },
  ])('explains saved-record processing without claiming completion: %j', async state => {
    mocks.recordGet.mockResolvedValue({ ...RECORD, audio: { ...RECORD.audio!, captureStatus: 'ready', transcriptionStatus: state.transcription, diarizationStatus: state.diarization, sizeBytes: 1024 } });
    mocks.recordingSnapshot.mockResolvedValue(null);
    render(<RecordDetail recordId={RECORD.id} isActive={false} />);
    expect(await screen.findByText(state.label)).toBeInTheDocument();
    expect(screen.getByTestId('record-title-status')).toHaveTextContent(/处理中|Processing/);
    expect(screen.queryByRole('button', { name: /开始转录|Start transcription/ })).not.toBeInTheDocument();
  });

  it.each([true, false])('offers explicit reprocessing of a completed final (has segments: %s) and keeps its old text', async hasSegments => {
    mocks.recordGet.mockResolvedValue({ ...RECORD, audio: { ...RECORD.audio!, captureStatus: 'ready', transcriptionStatus: 'ready', diarizationStatus: 'ready', sizeBytes: 1024 } });
    mocks.recordingSnapshot.mockResolvedValue(null);
    mocks.recordTranscript.mockResolvedValue({
      schemaVersion: 1, recordId: RECORD.id, projectionRevision: 1, state: 'recording_final', sampleRate: 16000,
      provenance: { provider: 'sherpa-onnx', modelPackRevision: 'legacy-test', onnxRuntimeVersion: 'test' },
      segments: hasSegments ? [{ segmentId: 'old-final', track: 'microphone', startSample: 0, endSample: 8000, text: '保留旧稿直到重跑成功', revision: 1 }] : [],
    });
    render(<RecordDetail recordId={RECORD.id} isActive={false} />);
    fireEvent.click(await screen.findByTitle(/更多记录操作|More record actions/));
    expect(mocks.recordStartTranscription).not.toHaveBeenCalled();
    const rerun = await screen.findByRole('button', { name: /重新转写|Transcribe again/ });
    expect(rerun).toBeEnabled();
    mocks.recordGet.mockResolvedValue({ ...RECORD, audio: { ...RECORD.audio!, captureStatus: 'ready', transcriptionStatus: 'queued', diarizationStatus: 'queued', sizeBytes: 1024 } });
    fireEvent.click(rerun);
    await waitFor(() => expect(mocks.recordStartTranscription).toHaveBeenCalledExactlyOnceWith(RECORD.id));
    if (hasSegments) expect(screen.getByText('保留旧稿直到重跑成功')).toBeInTheDocument();
    fireEvent.click(await screen.findByTitle(/更多记录操作|More record actions/));
    expect(await screen.findByRole('button', { name: /重新转写|Transcribe again/ })).toBeDisabled();
  });

  it('shows the Hub quota retry time and lets the user cancel the deferred job', async () => {
    mocks.recordingSnapshot.mockResolvedValue(null);
    mocks.recordGet.mockResolvedValue({ ...RECORD, audio: { ...RECORD.audio!, captureStatus: 'ready', transcriptionStatus: 'queued' } });
    mocks.cloudJob.mockResolvedValue({ state: 'queued', stage: 'copying', error: { code: 'quota_exceeded' }, cloud: { retryAt: '2030-01-02T12:00:00Z' } });
    render(<RecordDetail recordId={RECORD.id} isActive={false} />);
    expect(await screen.findByText(/(Quota reached|额度已用完).*2030/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Cancel transcription|取消转写/ }));
    await waitFor(() => expect(mocks.cancelJob).toHaveBeenCalledWith(RECORD.id));
  });

  it('shows the speech_not_enabled message for failed cloud jobs without a cancel action', async () => {
    mocks.recordingSnapshot.mockResolvedValue(null);
    mocks.recordGet.mockResolvedValue({ ...RECORD, audio: { ...RECORD.audio!, captureStatus: 'ready', transcriptionStatus: 'queued' } });
    mocks.cloudJob.mockResolvedValue({ state: 'failed', stage: 'submitting', error: { code: 'speech_not_enabled' }, cloud: {} });
    render(<RecordDetail recordId={RECORD.id} isActive={false} />);
    expect(await screen.findByText(/未开通云转写，请使用本地模型或加入团队|Cloud transcription is not enabled/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Cancel transcription|取消转写/ })).not.toBeInTheDocument();
  });

  it('shows the speech_not_enabled hint on terminal record transcription failure', async () => {
    mocks.recordingSnapshot.mockResolvedValue(null);
    mocks.recordGet.mockResolvedValue({
      ...RECORD,
      audio: { ...RECORD.audio!, captureStatus: 'ready', transcriptionStatus: 'failed' },
      transcriptionFailure: { code: 'speech_not_enabled', stage: 'transcribing', updatedAt: '2026-12-06T00:00:00Z' },
    });
    render(<RecordDetail recordId={RECORD.id} isActive={false} />);
    expect(await screen.findByText(/未开通云转写，请使用本地模型或加入团队|Cloud transcription is not enabled/)).toBeInTheDocument();
  });

  it('surfaces speech_not_enabled when starting cloud transcription fails synchronously', async () => {
    mocks.consent = true;
    mocks.recordingSnapshot.mockResolvedValue(null);
    mocks.recordGet.mockResolvedValue({ ...RECORD, audio: { ...RECORD.audio!, captureStatus: 'ready', transcriptionStatus: 'not_started', sizeBytes: 1024 } });
    mocks.recordStartTranscription.mockRejectedValueOnce({ code: 'speech_not_enabled', message: 'speech_not_enabled' });
    render(<RecordDetail recordId={RECORD.id} isActive={false} />);
    fireEvent.click(await screen.findByRole('button', { name: /开始转录|Start transcription/ }));
    await waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalledWith(
        expect.stringMatching(/未开通云转写，请使用本地模型或加入团队|Cloud transcription is not enabled/),
      );
    });
  });

  it.each(['signedOut', 'needsRelogin', 'decline', 'confirm', 'save failure'])(
    'admits a new cloud transcription only after login and saved consent (%s)',
    async scenario => {
      mocks.consent = false;
      mocks.recordingSnapshot.mockResolvedValue(null);
      mocks.recordGet.mockResolvedValue({ ...RECORD, audio: { ...RECORD.audio!, captureStatus: 'ready', transcriptionStatus: 'not_started', sizeBytes: 1024 } });
      const loginRequired = scenario === 'signedOut' || scenario === 'needsRelogin';
      if (loginRequired) mocks.account.mockResolvedValue({ state: scenario });
      if (scenario === 'save failure') mocks.updateConfig.mockRejectedValueOnce(new Error());
      render(<RecordDetail recordId={RECORD.id} isActive={false} />);
      const loginRequested = vi.fn();
      window.addEventListener('open-account-login', loginRequested);
      try {
        fireEvent.click(await screen.findByRole('button', { name: /开始转录|Start transcription/ }));
        if (loginRequired) {
          await waitFor(() => expect(mocks.toastInfo).toHaveBeenCalled());
          expect(loginRequested).toHaveBeenCalledOnce();
          expect(mocks.updateConfig).not.toHaveBeenCalled();
        } else {
          const confirm = await screen.findByRole('button', { name: /允许上传并转写|Allow upload and transcribe/ });
          expect(mocks.recordStartTranscription).not.toHaveBeenCalled();
          fireEvent.click(scenario === 'decline' ? screen.getByRole('button', { name: /取消|Cancel/ }) : confirm);
          if (scenario === 'decline') expect(mocks.updateConfig).not.toHaveBeenCalled();
          else await waitFor(() => expect(mocks.updateConfig).toHaveBeenCalledWith({ cloudSpeechUploadConsent: true }));
          if (scenario === 'save failure') await waitFor(() => expect(mocks.toastError).toHaveBeenCalled());
        }
        if (scenario === 'confirm') await waitFor(() => expect(mocks.recordStartTranscription).toHaveBeenCalledOnce());
        else expect(mocks.recordStartTranscription).not.toHaveBeenCalled();
      } finally {
        window.removeEventListener('open-account-login', loginRequested);
      }
    },
  );

  it.each([
    { capture: 'ready', transcription: 'finalizing', diarization: 'running', usable: true },
    { capture: 'ready', transcription: 'ready', diarization: 'running', usable: true },
  ])('does not admit another rerun while unavailable: %j', async state => {
    mocks.recordGet.mockResolvedValue({ ...RECORD, audio: { ...RECORD.audio!, captureStatus: state.capture, transcriptionStatus: state.transcription, diarizationStatus: state.diarization, sizeBytes: 1024 } });
    mocks.recordingSnapshot.mockResolvedValue(null);
    mocks.recordTranscript.mockResolvedValue({ schemaVersion: 1, recordId: RECORD.id, projectionRevision: 1, state: 'recording_final', sampleRate: 16000, provenance: { provider: 'sherpa-onnx', modelPackRevision: 'test', onnxRuntimeVersion: 'test' }, segments: [] });
    render(<RecordDetail recordId={RECORD.id} isActive={false} />);
    fireEvent.click(await screen.findByTitle(/更多记录操作|More record actions/));
    const rerun = await screen.findByRole('button', { name: /重新转写|Transcribe again/ });
    expect(rerun).toBeDisabled();
    fireEvent.click(rerun);
    expect(mocks.recordStartTranscription).not.toHaveBeenCalled();
  });

  it('does not offer final reprocessing while this Record still owns capture', async () => {
    mocks.recordTranscript.mockResolvedValue({ schemaVersion: 1, recordId: RECORD.id, projectionRevision: 1, state: 'live', sampleRate: 16000, provenance: { provider: 'sherpa-onnx', modelPackRevision: 'test', onnxRuntimeVersion: 'test' }, segments: [] });
    render(<RecordDetail recordId={RECORD.id} isActive={false} initialRecordingSnapshot={SNAPSHOT} />);
    fireEvent.click(await screen.findByTitle(/更多记录操作|More record actions/));
    expect(screen.queryByRole('button', { name: /重新转写|Transcribe again/ })).not.toBeInTheDocument();
    expect(mocks.recordStartTranscription).not.toHaveBeenCalled();
  });

  it('shows one focused detail menu with AI discussion and Markdown export', async () => {
    mocks.recordGet.mockResolvedValue({
      ...RECORD,
      audio: {
        ...RECORD.audio!,
        captureStatus: 'ready',
        transcriptionStatus: 'ready',
        sizeBytes: 1_024,
      },
    });
    mocks.recordingSnapshot.mockResolvedValue(null);

    render(<RecordDetail recordId={RECORD.id} isActive={false} />);

    fireEvent.click(
      await screen.findByTitle(/更多记录操作|More record actions/),
    );
    expect(
      screen.getByRole('button', { name: /AI 讨论|Discuss with AI/ }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', {
        name: /导出转写文本与笔记|Export transcript and notes/,
      }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/录音来源设置|Recording source/)).toBeNull();
    expect(screen.queryByText(/导出纯文本纪要|Export plain text/)).toBeNull();
  });

  it('copies one transcript segment and restores the copy label after three seconds', async () => {
    mocks.recordTranscript.mockResolvedValue({
      schemaVersion: 1,
      recordId: RECORD.id,
      projectionRevision: 1,
      state: 'live',
      sampleRate: 16_000,
      provenance: {
        provider: 'sherpa-onnx',
        modelPackRevision: 'test',
        onnxRuntimeVersion: 'test',
      },
      segments: [
        {
          segmentId: 'copy-segment',
          track: 'microphone',
          startSample: 0,
          endSample: 16_000,
          text: '复制这一条转写。',
          revision: 1,
        },
      ],
    });

    render(
      <RecordDetail
        recordId={RECORD.id}
        isActive={false}
        initialRecordingSnapshot={SNAPSHOT}
      />,
    );

    const copyButton = await screen.findByRole('button', {
      name: /^(复制|Copy)$/,
    });
    const transcriptItem = copyButton.closest('article');
    expect(transcriptItem).not.toHaveClass('pr-16');
    expect(copyButton).toHaveClass(
      'absolute',
      'opacity-0',
      'group-hover:opacity-100',
      'focus-visible:opacity-100',
    );
    expect(screen.getByTestId('transcript-copy-mask')).toHaveClass(
      'bg-gradient-to-r',
      'from-[var(--paper-elevated-a0)]',
      'to-[var(--paper-elevated)]',
    );
    vi.useFakeTimers();
    try {
      await act(async () => {
        fireEvent.click(copyButton);
        await Promise.resolve();
      });
      expect(mocks.copyPlainText).toHaveBeenCalledWith('复制这一条转写。');
      expect(screen.getByRole('button', { name: /已复制|Copied/ })).toBe(
        copyButton,
      );
      expect(copyButton).toHaveClass('opacity-0');
      expect(copyButton).not.toHaveClass('opacity-100');

      act(() => vi.advanceTimersByTime(3_000));
      expect(screen.getByRole('button', { name: /^(复制|Copy)$/ })).toBe(
        copyButton,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders the manager media clock without projecting wall time', async () => {
    const now = vi
      .spyOn(Date, 'now')
      .mockReturnValue(SNAPSHOT.startedAtWallTime + 500_000);

    render(
      <RecordDetail
        recordId={RECORD.id}
        isActive={false}
        initialRecordingSnapshot={SNAPSHOT}
      />,
    );

    expect(
      await screen.findByTestId('recording-media-duration'),
    ).toHaveTextContent('00:10');
    now.mockRestore();
  });

  it('shows the non-blocking warning when the recording wake lock is unavailable', async () => {
    const warningSnapshot = {
      ...SNAPSHOT,
      warnings: [{ code: 'RECORDING_WAKE_LOCK_UNAVAILABLE' }],
    };
    mocks.recordingSnapshot.mockResolvedValue(warningSnapshot);

    render(
      <RecordDetail
        recordId={RECORD.id}
        isActive={false}
        initialRecordingSnapshot={warningSnapshot}
      />,
    );

    expect(
      await screen.findByText(
        /无法阻止系统自动休眠|Could not prevent automatic sleep/,
      ),
    ).toHaveAttribute('role', 'status');
  });

  it('builds cross-platform export names from the safe title without Record identity', () => {
    expect(
      safeRecordExportBaseName('  Roadmap: Q3/Q4?  ', 'Untitled record'),
    ).toBe('Roadmap- Q3-Q4-');
    expect(safeRecordExportBaseName('CON', 'Untitled record')).toBe(
      'CON-record',
    );
    expect(safeRecordExportBaseName('...', 'Untitled record')).toBe(
      'Untitled record',
    );
  });
  it.each([
    [
      'SPEECH_LOCAL_ENGINE_REMOVED',
      /本地识别已移除|local speech recognition was removed/i,
    ],
    ['SPEECH_CORRUPT_MEDIA', /音频解码失败|audio could not be decoded/i],
    [
      'SPEECH_PUBLISH_FAILED',
      /转写结果保存失败|transcript could not be saved/i,
    ],
  ])(
    'explains %s while preserving the recording retry action',
    async (code, hint) => {
      mocks.recordGet.mockResolvedValue({
        ...RECORD,
        audio: {
          ...RECORD.audio!,
          captureStatus: 'ready',
          transcriptionStatus: 'failed',
        },
        transcriptionFailure: { code, stage: 'transcribing', retryable: true },
      });
      mocks.recordingSnapshot.mockResolvedValue(null);
      render(<RecordDetail recordId={RECORD.id} isActive />);
      expect(await screen.findByText(hint)).toBeInTheDocument();
      expect(screen.getByText(code)).toBeInTheDocument();
      fireEvent.click(
        screen.getByRole('button', { name: /重新转录|Retry transcription/i }),
      );
      await waitFor(() =>
        expect(mocks.recordStartTranscription).toHaveBeenCalledWith(RECORD.id),
      );
    },
  );


});
