import type {
  App,
  Editor,
  EditorPosition,
  FuzzyMatch,
  MarkdownView,
  Notice,
  Plugin,
  PluginManifest,
  PluginSettingTab,
  TAbstractFile,
  TFile,
  TFolder,
  Vault,
} from "obsidian";
import type { DecorationSet, EditorView } from "@codemirror/view";
import type { StateEffectType, StateField } from "@codemirror/state";

declare module "obsidian" {
  interface App {
    plugins?: {
      getPlugin?(id: string): unknown;
    };
    commands?: {
      commands?: Record<string, { id?: string; name?: string }>;
    };
    mobileToolbar?: Record<string, unknown>;
    saveLocalStorage?(key: string, data: unknown): void;
    loadLocalStorage?(key: string): unknown;
  }

  interface Vault {
    getConfig?(key: string): unknown;
    setConfig?(key: string, value: unknown): void;
    trigger?(name: string, ...data: unknown[]): void;
  }

  interface DataAdapter {
    getBasePath?(): string;
    getFullPath?(normalizedPath: string): string;
    getResourcePath?(normalizedPath: string): string;
  }

  interface Workspace {
    protocolHandler?: {
      unregister?(action: string): void;
      handlers?: Map<string, unknown>;
    };
    protocolHandlers?: Map<string, unknown>;
    unregisterObsidianProtocolHandler?(action: string): void;
    mobileToolbar?: Record<string, unknown>;
    activeLeaf?: {
      view?: {
        getViewType?(): string;
      };
    } | null;
    leftSplit?: { collapsed?: boolean } | null;
    rightSplit?: { collapsed?: boolean } | null;
  }

  interface Editor {
    cm?: EditorView;
  }

  interface Notice {
    noticeEl?: HTMLElement;
    containerEl?: HTMLElement;
  }

  interface MarkdownPreviewView {
    containerEl?: HTMLElement;
    rerender?(full?: boolean): void;
  }
}

declare global {
  type ObsidianApp = App;
  type ObsidianEditor = Editor;
  type ObsidianEditorPos = EditorPosition;
  type ObsidianTFile = TFile;
  type ObsidianTFolder = TFolder;
  type ObsidianTAbstractFile = TAbstractFile;
  type ObsidianVault = Vault;
  type ObsidianMarkdownView = MarkdownView;
  type ObsidianNotice = Notice;
  type ObsidianFuzzyMatch<T> = FuzzyMatch<T>;
  type CmEditorView = EditorView;

  interface AvakFallbackAudioEvent {
    inputBuffer: AudioBuffer;
    outputBuffer: AudioBuffer;
  }

  interface AvakFallbackAudioNode extends AudioNode {
    onaudioprocess: ((ev: AvakFallbackAudioEvent) => void) | null;
  }

  interface AvakSyncJsonCue {
    start?: number;
    end?: number;
    text?: string;
    words?: unknown[];
  }

  interface AvakSyncJsonFile {
    cues?: AvakSyncJsonCue[];
    w?: unknown[];
  }

  interface AvakTimingNoteEntry {
    t: number;
    w: AvakWordTuple[];
    sections?: Record<string, { t: number; w: AvakWordTuple[] }>;
  }

  interface AvakApiStartOptions {
    language?: string;
    liveInsert?: boolean;
    recordAudio?: boolean;
    stripFeedPeriods?: boolean;
    onStatus?(status: string): void;
    onDownloadProgress?(progress: AvakDownloadProgress | null): void;
    onStateChange?(state: string): void;
    onVolume?(rms: number): void;
    onDurationTick?(sec: number): void;
    onTranscript?(text: string, detail: { committed: string; partial: string }): void;
    onError?(msg: string): void;
  }

  interface AvakApiStopOptions {
    saveToVault?: boolean;
    skipAutoSave?: boolean;
    audioFolder?: string;
  }

  interface AvakApiFileOptions {
    language?: string;
    range?: AvakFileRange | null;
    vaultFilePath?: string;
    includeTimestamps?: boolean;
    saveToVault?: boolean;
    skipAutoSave?: boolean;
    onStatus?(status: string): void;
    onDownloadProgress?(progress: AvakDownloadProgress | null): void;
    onProgress?(progress: AvakFileProgress): void;
    onTranscript?(text: string, detail: { committed: string; partial: string }): void;
    onError?(msg: string): void;
  }

  interface AvakApiBatchFileOptions {
    language?: string;
    includeTimestamps?: boolean;
    saveToVault?: boolean;
    skipAutoSave?: boolean;
    stopOnError?: boolean;
    onFileStart?(info: { index: number; total: number; file: File; name: string }): void;
    onStatus?(status: string, ctx: { index: number; total: number; file: File }): void;
    onDownloadProgress?(progress: AvakDownloadProgress | null): void;
    onFileProgress?(progress: AvakFileProgress & { index: number; total: number; file: File }): void;
    onTranscript?(text: string, detail: { committed: string; partial: string; index: number; total: number; file: File }): void;
    onFileError?(msg: string, ctx: { index: number; total: number; file: File; info?: AvakCrashInfo }): void;
    onFileComplete?(entry: { index: number; name: string; baseName: string; text: string; error: string | null }): void;
  }

  interface AvakQueueDragState {
    mode: string;
    pointerId?: number;
    startX?: number;
    originSec: number;
    initStart: number;
    initEnd: number;
    minGap: number;
  }

  interface Window {
    AvakAPI?: AvakPublicApi;
    AvakPlugins?: Record<string, AvakPublicApi>;
    VoiceTypePlugins?: Record<string, AvakPublicApi>;
    webkitAudioContext?: typeof AudioContext;
    webkitOfflineAudioContext?: typeof OfflineAudioContext;
  }

  interface Document {
    webkitFullscreenElement?: Element | null;
    webkitExitFullscreen?(): Promise<void> | void;
  }

  interface HTMLElement {
    webkitRequestFullscreen?(): Promise<void> | void;
  }

  interface HTMLMediaElement {
    captureStream?(): MediaStream;
    mozCaptureStream?(): MediaStream;
    preservesPitch?: boolean;
    webkitPreservesPitch?: boolean;
  }

  interface HTMLVideoElement {
    webkitEnterFullscreen?(): void;
    disableRemotePlayback?: boolean;
  }

  interface File {
    _avakVaultPath?: string;
    _avakLocalPath?: string;
    path?: string;
  }

  interface PerformanceMemoryInfo {
    usedJSHeapSize: number;
    totalJSHeapSize: number;
    jsHeapSizeLimit: number;
  }

  interface Performance {
    memory?: PerformanceMemoryInfo;
  }

  interface ElectronModuleLike {
    webUtils?: {
      getPathForFile?(file: File): string;
    };
    default?: {
      webUtils?: {
        getPathForFile?(file: File): string;
      };
    };
  }

  interface ApiProfile {
    id: string;
    name: string;
    endpoint: string;
    apiKey: string;
    model: string;
    responseFormat: string;
    prompt: string;
    extraHeaders: string;
    liveChunkSeconds: number;
  }

  interface AvakFileRange {
    start: number;
    end: number;
  }

  interface AvakMediaMeta {
    vaultPath?: string;
    localPath?: string;
    sessionId?: string;
    title?: string;
    fromFrontmatter?: boolean;
  }

  interface AvakHistoryEntry {
    id: string;
    name: string;
    vaultPath: string;
    localPath: string;
    size: number;
    duration: number;
    lastRange: AvakFileRange | null;
    notePath: string;
    lastUsedAt: number;
  }

  interface AvakSettings {
    language: string;
    uiLanguage: string;
    directInsertMode: boolean;
    fileDirectInsertMode: boolean;
    showTranscribeInContextMenu: boolean;
    batchOutputMode: string;
    micButtonPosition: string;
    workEverywhere: boolean;
    autoShowMicOnFocus: boolean;
    autoUnloadOnIdleMobile: boolean;
    processingMode: string;
    idleUnloadMinutes: number;
    recordMeetingAudio: boolean;
    enableSystemAudioCapture: boolean;
    audioSaveFolder: string;
    autoSaveTranscripts: boolean;
    autoSaveApiTranscripts: boolean;
    transcriptSaveFolder: string;
    maxSavedTranscripts: number;
    enableCustomAudioPlayer: boolean;
    playerVolume: number;
    autoSaveSeparateSyncFile: boolean;
    syncFileFormat: string;
    syncSaveFolder: string;
    syncDataFolder: string;
    calendarType: string;
    usePersianNumbers: boolean;
    hijriBasis: string;
    enableFrontmatter: boolean;
    frontmatterTemplate: string;
    migratedAvakFolder?: boolean;
    migratedAutoShowMicDefault?: boolean;
    confirmBeforeInsert?: boolean;
    lastSeenVersion: string;
    tinyAsrLastNotified?: string;
    engineMode: string;
    activeApiProfileId: string;
    apiProfiles: ApiProfile[];
    timestampMode: string;
    timestampIntervalSec: number;
    playbackHighlightMode: string;
    playbackHighlightColor: string;
    enableVoiceCommands: boolean;
    voiceCommandMode: string;
    voiceCommandsCustom: string;
    maxRevisionWords: number;
    folderFilterMode: string;
    folderFilterList: string;
    showInMobileToolbar: boolean;
    addAudioPathToFrontmatter: boolean;
    copyAudioToVaultByDefault: boolean;
    readAudioFromFrontmatter: boolean;
    frontmatterAudioKey: string;
    fileHistory: AvakHistoryEntry[];
    noteAudioBindings: Record<string, AvakMediaMeta>;
    noteSectionAudioBindings?: Record<string, Record<string, AvakMediaMeta>>;
    videoSubtitlesEnabled: boolean;
    videoSubtitleLanguage: string;
    videoSubtitleFontSize: number;
    videoSubtitleColor: string;
    videoSubtitleBgColor: string;
    videoSubtitleBgOpacity: number;
    videoSubtitleBottomOffset: number;
    videoSubtitleOffsetSec: number;
  }

  interface AvakUiText {
    settings: string;
    uiLanguage: string;
    recognitionLanguage: string;
    recognitionDesc: string;
    directInsert: string;
    directInsertDesc: string;
    fileDirectInsert: string;
    fileDirectInsertDesc: string;
    showTranscribeInContextMenu: string;
    showTranscribeInContextMenuDesc: string;
    transcribeWithAvak: string;
    vaultMediaReadError: string;
    pickFolder: string;
    noMediaInFolder: string;
    micPosition: string;
    micPositionDesc: string;
    micPosCursor: string;
    micPosBottomRight: string;
    micPosBottomLeft: string;
    autoSaveTranscripts: string;
    autoSaveTranscriptsDesc: string;
    transcriptFolder: string;
    transcriptFolderDesc: string;
    autoUnload: string;
    autoDesc: string;
    idleUnload: string;
    idleUnloadDesc: string;
    recordAudio: string;
    recordAudioDesc: string;
    audioFolder: string;
    audioFolderDesc: string;
    storage: string;
    deleteAll: string;
    downloading: string;
    ready: string;
    offline: string;
    cancel: string;
    start: string;
    stop: string;
    finalizing: string;
    command: string;
    checking: string;
    loading: string;
    listening: string;
    stopped: string;
    cancelled: string;
  }

  type AvakWordTuple = [string, number, number, number];

  interface AvakTimedWord {
    text?: string;
    word?: string;
    start?: number | string | null;
    end?: number | string | null;
    startSec?: number | null;
    endSec?: number | null;
    sid?: number;
  }

  interface AvakSubtitleWord {
    text: string;
    startSec: number;
    endSec: number;
  }

  interface AvakSubtitleCue {
    id: number;
    startSec: number;
    endSec: number;
    text: string;
    words: AvakSubtitleWord[];
    finalized: boolean;
  }

  interface AvakStaticSubtitleCue {
    start: number;
    end: number;
    text: string;
  }

  interface AvakBufferState {
    mode: string;
    aheadSec: number;
    targetAheadSec: number;
    streamOriginSec: number;
    bufferedMinSec: number;
    processedUntilSec: number;
    cueCount: number;
    buffering: boolean;
    streamEnded: boolean;
  }

  interface AvakSectionContext {
    sectionTitle: string;
    sectionMediaLink: string;
  }

  interface AvakEditorTarget {
    type: string;
    domEl: HTMLElement | null;
    editor: Editor | null;
    from: EditorPosition | null;
    to: EditorPosition | null;
    filePath?: string | null;
    fileName?: string | null;
    appendToEnd?: boolean;
  }

  interface AvakSessionMedia {
    url: string;
    name: string;
    isVideo: boolean;
  }

  interface AvakLastAudioSession {
    file: File;
    sessionId: string;
    selectedRange: AvakFileRange | null;
    includeTimestamps: boolean;
    addAudioToFrontmatter: boolean;
    copyFileToVault: boolean;
  }

  interface AvakFileProgress {
    percent: number;
    processedSeconds: number;
    totalSeconds: number;
    currentPositionSec: number;
    rangeStartSec: number;
    rangeEndSec: number;
    segmentIndex: number;
    totalSegments: number;
  }

  interface AvakDownloadProgress {
    assetLabel: string;
    loadedBytes: number;
    totalBytes: number;
    percent: number;
  }

  interface AvakCrashInfo {
    status: string;
    isCancelled: boolean;
    stage: string;
    fileName: string;
    fileSize: number;
    fileDuration: number;
    rangeStart: number;
    rangeEnd: number;
    lastPositionSec: number;
    percent: number;
    transcript: string;
    savedNotePath: string | null;
    errorMessage: string;
  }

  interface AvakFileCheckpoint {
    status?: string;
    stage?: string;
    fileName?: string;
    fileSize?: number;
    fileDuration?: number;
    rangeStart?: number;
    rangeEnd?: number;
    lastPositionSec?: number;
    percent?: number;
    language?: string;
    transcript?: string;
    transcriptTruncated?: boolean;
    savedNotePath?: string | null;
    errorMessage?: string;
    savedAt?: number;
  }

  interface AvakPerfReport {
    fileName: string;
    engineMode: string;
    processingMode: string;
    resampler: string;
    audioDurationSec: number;
    decodeMs: number;
    transcribeMs: number;
    totalMs: number;
    rtf: number;
    chunkCount: number;
    avgChunkMs: number;
    maxChunkMs: number;
    yieldMsTotal: number;
    peakHeapMb: number | null;
    savedAt: number;
  }

  interface AvakAssetDescriptor {
    id: string;
    label: string;
    labelFa?: string;
    url: string;
    gzipped: boolean;
    approxBytes: number;
  }

  interface AvakAssetStatus extends AvakAssetDescriptor {
    cached: boolean;
    sizeBytes: number;
  }

  interface AvakAssetRecord {
    id: string;
    sizeBytes: number;
    savedAt: number;
    sourceSha: string | null;
    data: ArrayBuffer;
  }

  interface AvakUpdateInfo {
    id: string;
    label: string;
    remoteSha: string;
  }

  interface AvakUpdateCheckResult {
    available: boolean;
    updates?: AvakUpdateInfo[];
    error?: unknown;
  }

  interface AvakEngineEvent {
    type: string;
    text?: string;
    startSec?: number | null;
    endSec?: number | null;
    words?: AvakTimedWord[] | null;
    language?: string;
    errorMessage?: string;
  }

  interface PersianCalendarEventItem {
    title?: string | { fa?: string; en?: string };
  }

  interface PersianCalendarApi {
    gregorianToJalali?(gy: number, gm: number, gd: number): { jy: number; jm: number; jd: number } | null;
    jalaliMonthName?(jm: number, lang?: string): string;
    seasonName?(idx: number, lang?: string): string;
    gregorianToHijri?(gy: number, gm: number, gd: number, opts?: { base?: string }): { hy: number; hm: number; hd: number } | null;
    checkHoliday?(date: Date): boolean;
    dateToEvents?(date: Date, opts?: { base?: string }): PersianCalendarEventItem[];
    toFaNumber?(s: string): string;
    toEnNumber?(s: string): string;
  }

  interface AvakDateTokens {
    hasPersianCalendarPlugin: boolean;
    date: string;
    jalali_date: string;
    jalali_year: string;
    jalali_month: string;
    jalali_month_name: string;
    jalali_month_name_en: string;
    jalali_day: string;
    season: string;
    season_en: string;
    gregorian_date: string;
    hijri_date: string;
    time: string;
    datetime: string;
    holiday: string;
    events: string;
    fileDateStamp: string;
  }

  interface AvakVoiceCommandRule {
    phrase: string;
    words: string[];
    output: string;
    isMultiWord: boolean;
  }

  interface AvakVoiceCommandOp {
    type: "text" | "delete_word";
    value?: string;
  }

  interface AvakSyncToken {
    norm: string;
    from: number;
    to: number;
    node?: Text;
    rawAfter?: string;
  }

  interface AvakAlignedWord {
    s: number;
    e: number;
    sid: number;
    from: number;
    to: number;
    tokIdx?: number;
    sf?: number;
    st?: number;
    sFirstTok?: number;
    sLastTok?: number;
  }

  interface AvakSyncCue {
    start: number;
    end: number;
    text: string;
    words?: Array<[string, number, number]>;
  }

  interface AvakRemoteLock {
    instanceId: string;
    vaultName: string;
    kind: string;
    updatedAt: number;
  }

  interface AvakCoordinatorMessage {
    type?: string;
    targetInstanceId?: string;
    fromVault?: string;
    fromInstanceId?: string;
    instanceId?: string;
    vaultName?: string;
    kind?: string;
    updatedAt?: number;
    ts?: number;
  }

  interface AvakConfirmOptions {
    fa?: boolean;
    icon?: string;
    title?: string;
    badge?: string;
    message?: string;
    confirmText?: string;
    cancelText?: string;
  }

  interface AvakDictationOptions {
    language?: string;
    uiLanguage?: string;
    title?: string;
    placeholder?: string;
    confirmText?: string;
    initialText?: string;
    autoStart?: boolean;
    stripFeedPeriods?: boolean;
    onTranscript?(text: string): void;
  }

  interface AvakWhatsNewOptions {
    isFreshInstall?: boolean;
    isAutoPopup?: boolean;
  }

  interface AvakChangelogEntry {
    version: string;
    date: string;
    body: string;
    lines?: string[];
  }

  interface AvakChangelogSectionItem {
    title: string;
    desc: string;
  }

  interface AvakChangelogSection {
    title: string;
    items: AvakChangelogSectionItem[];
  }

  interface AvakAttachInputOptions {
    uiLanguage?: string;
    language?: string;
    mode?: "append" | "replace" | "cursor";
    buttonClass?: string;
    buttonContainer?: HTMLElement | null;
    stripFeedPeriods?: boolean;
    onStart?(): void;
    onTranscript?(text: string, fullValue: string): void;
    onStop?(text: string, fullValue: string): void;
    onError?(err: string): void;
  }

  interface AvakAttachInputController {
    button: HTMLButtonElement;
    start(): Promise<void>;
    stop(): Promise<AvakStopResult | null>;
    toggle(): Promise<AvakStopResult | null | void>;
    isRecording(): boolean;
    destroy(): void;
  }

  interface AvakSeekbarController {
    el: HTMLDivElement;
    updateProgress(curSec: number, durSec: number): void;
    setCenterLabel(label: string): void;
    reset?(): void;
  }

  interface AvakVolumeControl {
    el: HTMLDivElement;
    sync(): void;
    applySavedToMedia(media: HTMLMediaElement | null): void;
    dispose(): void;
  }

  interface AvakMobileBounds {
    visTop: number;
    visLeft: number;
    visH: number;
    visW: number;
    safeTop: number;
    safeBottom: number;
    kbOpen: boolean;
  }

  interface AvakMobileKeyboardWatcher {
    sync(): void;
    dispose(): void;
  }

  interface AvakScrollSnapshot {
    restore(): void;
    cancel?(): void;
  }

  interface AvakLiveWidgetController {
    editor: Editor;
    pos: number;
    text: string;
    domEl: HTMLElement | null;
  }

  interface AvakLivePartialPayload {
    pos: number;
    text?: string;
    controller: AvakLiveWidgetController;
  }

  interface AvakLivePartialExtension {
    setEffect: StateEffectType<AvakLivePartialPayload | null>;
    field: StateField<DecorationSet>;
  }

  interface AvakSyncHighlightPayload {
    from: number;
    to: number;
    mode: string;
  }

  interface AvakSyncHighlightExtension {
    setHighlight: StateEffectType<AvakSyncHighlightPayload | null>;
    field: StateField<DecorationSet>;
  }

  interface AvakAudioCaptureCallbacks {
    directPort?: MessagePort | null;
    sendPcmToMain?: boolean;
    onPcmChunk?(chunk: Float32Array): void;
    onVolumeLevel?(rms: number): void;
    onError?(err: Error): void;
  }

  interface AvakMediaCaptureCallbacks {
    directPort?: MessagePort | null;
    sendPcmToMain?: boolean;
    onPcmChunk?(chunk: Float32Array): void;
    onVolumeLevel?(rms: number): void;
    onError?(err: Error): void;
  }

  interface AvakRecognitionCallbacks {
    onStatus?(status: string): void;
    onDownloadProgress?(progress: AvakDownloadProgress | null): void;
    onStateChange?(isRecording: boolean): void;
    onPauseChange?(paused: boolean): void;
    onVolume?(rms: number): void;
    onDurationTick?(sec: number): void;
    onTranscriptUpdate?(committed: string, partial: string): void;
    onError?(msg: string, crashInfo?: AvakCrashInfo): void;
  }

  interface AvakMediaSubCallbacks {
    tfile?: TFile | null;
    onStatus?(status: string): void;
    onDownloadProgress?(progress: AvakDownloadProgress | null): void;
    onSubtitleCue?(cue: AvakSubtitleCue): void;
    onSubtitleText?(text: string, kind: string, cue: AvakSubtitleCue): void;
    onBufferState?(state: AvakBufferState): void;
    onReady?(): void;
    onError?(err: Error): void;
  }

  interface AvakTimeAnchor {
    sampleSec: number;
    mediaSec: number;
  }

  interface AvakMediaSubState {
    mediaEl: HTMLMediaElement;
    language: string;
    callbacks: AvakMediaSubCallbacks;
    tfile: TFile | null;
    mode: string;
    disposed: boolean;
    paused: boolean;
    streamOriginSec: number;
    bufferedMinSec: number;
    lastCueEndSec: number;
    streamPushedSamples: number;
    lookaheadSec: number;
    streamEnded: boolean;
    finishingStream: boolean;
    emittedCueCount: number;
    lastBufferEmitAt: number;
    eof: boolean;
    updateBackpressure: (() => void) | null;
    proxyRate: number;
    proxyCaptureActive: boolean;
    proxyWantRunning: boolean;
    proxyPlayPending: boolean;
    proxyResumeAnchorNeeded: boolean;
    proxyResumeRefTime: number;
    proxyListeners: Array<[string, EventListener]> | null;
    pcmQueue: Float32Array[];
    queueHeadOffset: number;
    capturedSamples: number;
    queuedSamples: number;
    timeMap: AvakTimeAnchor[] | null;
    lastAnchorSampleSec: number;
    lastAnchorMediaSec: number;
    proxyEl: HTMLVideoElement | null;
    proxyContext: AudioContext | null;
    proxySource: MediaElementAudioSourceNode | null;
    proxySilentGain: GainNode | null;
    proxyWorklet: AudioWorkletNode | null;
    proxyFallback: AvakFallbackAudioNode | null;
    proxySyncTimer: number | null;
    cursorSample: number;
    pcm: Float32Array | null;
    totalSamples: number;
    pumpTimer: number | null;
    pumpTick: (() => void) | null;
    channel: MessageChannel | null;
    unsubscribe: (() => void) | null;
  }

  interface AvakStartOptions {
    recordAudio?: boolean;
    audioFolder?: string;
    sourceStream?: MediaStream | null;
  }

  interface AvakStopOptions {
    audioFolder?: string;
    skipAutoSave?: boolean;
  }

  interface AvakStopResult {
    text: string;
    savedAudio: { mode: string; path: string } | null;
    savedNotePath: string | null;
  }

  interface AvakTranscribeCallbacks {
    vaultFilePath?: string;
    onStateChange?(isRecording: boolean): void;
    onPauseChange?(paused: boolean): void;
    includeTimestamps?: boolean;
    addAudioToFrontmatter?: boolean;
    copyFileToVault?: boolean;
    skipAutoSave?: boolean;
    preloadedBuffer?: ArrayBuffer | null;
    targetNotePath?: string;
    targetRef?: AvakEditorTarget | null;
    onStatus?(status: string): void;
    onDownloadProgress?(progress: AvakDownloadProgress | null): void;
    onFileProgress?(progress: AvakFileProgress): void;
    onCommitChunk?(chunkText: string): void;
    onTranscriptUpdate?(committed: string, partial: string): void;
    onError?(msg: string, crashInfo?: AvakCrashInfo): void;
    onComplete?(transcript: string, savedNotePath: string | null, wordTimings?: AvakWordTuple[]): void;
  }

  interface AvakApiTranscribeOptions {
    language?: string;
    fileName?: string;
    requestWords?: boolean;
  }

  interface AvakApiWord {
    word: string;
    start: number;
    end: number;
  }

  interface AvakApiSegment {
    start: number;
    end: number;
    text: string;
    words: AvakApiWord[];
  }

  interface AvakApiTranscribeResult {
    text: string;
    segments: AvakApiSegment[];
    words: AvakApiWord[];
  }

  interface AvakBatchQueueItem {
    id: string;
    file: File;
    name: string;
    size: number;
    duration?: number;
    durationSec: number;
    _durationProbed?: boolean;
    status: string;
    error: string;
    selected: boolean;
    vaultPath: string;
    addedAt: number;
    wordTimings?: AvakWordTuple[] | null;
  }

  interface AvakFolderEntry {
    path: string;
    name: string;
    files: TFile[];
    totalSize: number;
  }

  interface AvakTinyAsrEngineLike {
    state: string;
    loadedModelKey: string | null;
    loadedLangs?: string[];
    liveQueuedSamples: number;
    load(wasmBuffer: ArrayBuffer, modelBuffer: ArrayBuffer, vadBuffer: ArrayBuffer, modelKey?: string): Promise<void>;
    startStream(language: string): Promise<void>;
    attachDirectAudioPort(port: MessagePort): boolean;
    detachDirectAudioPort(): void;
    pushAudioChunk(pcm16kMono: Float32Array): void;
    pushAudioChunkAndWait(pcm16kMono: Float32Array, timeoutMs?: number): Promise<void>;
    stopStream(timeoutMs?: number): Promise<void>;
    forceReset(): Promise<void>;
    onResult(listener: (event: AvakEngineEvent) => void): () => void;
    dispose(): Promise<void>;
  }

  interface AvakModelManagerLike {
    ensureCoreAssets(onProgress?: (p: AvakDownloadProgress) => void): Promise<{ wasm: ArrayBuffer; vad: ArrayBuffer }>;
    getModelDescriptor(language: string): AvakAssetDescriptor;
    ensureLanguageModel(language: string, onProgress?: (p: AvakDownloadProgress) => void): Promise<ArrayBuffer>;
    getAssetStatus(): Promise<AvakAssetStatus[]>;
    deleteAsset(id: string): Promise<void>;
    deleteAllAssets(): Promise<void>;
    checkForUpdates(language: string): Promise<AvakUpdateCheckResult>;
    updateAssetsForLanguage(language: string, onProgress?: (p: AvakDownloadProgress) => void): Promise<{ updated: number }>;
  }

  interface AvakRecognitionManagerLike {
    app: App | null;
    engine: AvakTinyAsrEngineLike;
    modelManager: AvakModelManagerLike;
    plugin: AvakPluginLike | null;
    coordinator?: AvakCoordinatorLike | null;
    settings: AvakSettings | null;
    uiLanguage: string;
    activeLanguage: string;
    isRecording: boolean;
    isPaused: boolean;
    isFilePaused: boolean;
    autoUnloadOnIdleMobile: boolean;
    idleDisposeMinutes: number;
    autoSaveTranscripts: boolean;
    transcriptSaveFolder: string;
    recordAudioEnabled: boolean;
    transcribeAbort: { cancelled: boolean } | null;
    setRecordAudioEnabled(enabled: boolean, audioFolder?: string): void;
    start(targetOrEditor: AvakEditorTarget | Editor | HTMLElement | null, language: string, liveInsertInEditor: boolean, callbacks: AvakRecognitionCallbacks, options?: AvakStartOptions): Promise<void>;
    stop(options?: AvakStopOptions): Promise<AvakStopResult | null>;
    cancel(): Promise<void>;
    pauseRecording(): Promise<void>;
    resumeRecording(newTarget?: AvakEditorTarget | Editor | HTMLElement | null): Promise<void>;
    togglePauseRecording(newTarget?: AvakEditorTarget | Editor | HTMLElement | null): Promise<boolean>;
    transcribeFile(file: File, language: string, range: AvakFileRange | AvakTranscribeCallbacks | null, callbacks?: AvakTranscribeCallbacks): Promise<string>;
    cancelFileTranscription(): void;
    toggleFilePause(): boolean;
    startMediaLiveSubtitles(mediaEl: HTMLMediaElement, language: string, callbacks?: AvakMediaSubCallbacks): Promise<boolean>;
    resetMediaLiveSubtitlesStream(newLanguage?: string | null): Promise<boolean>;
    pauseMediaLiveSubtitles(): void;
    resumeMediaLiveSubtitles(): void;
    stopMediaLiveSubtitles(opts?: { keepSeq?: boolean; keepBlobCache?: boolean }): Promise<void>;
    isMediaSubtitlePositionBuffered(targetSec: number): boolean;
  }

  interface AvakTimingStoreLike {
    getDataFolderPath(): string;
    openDataFolder(): Promise<boolean>;
    changeDataFolder(nextPath: string): Promise<boolean>;
    findExistingExternalSyncFile(notePath: string): TFile | null;
    writeExternalSyncFile(notePath: string, tuples: AvakWordTuple[], format?: string): Promise<string>;
    saveForNote(notePath: string, tuples: AvakWordTuple[], options?: { merge?: boolean; sectionKey?: string; writeExternal?: boolean; updateExistingExternal?: boolean }): Promise<void>;
    getForNote(notePath: string): Promise<AvakWordTuple[] | null>;
    getForNoteSection(notePath: string, sectionKey?: string): Promise<AvakWordTuple[] | null>;
    shiftForNote(notePath: string, deltaSec: number): Promise<void>;
    renameNote(oldPath: string, newPath: string): Promise<void>;
    deleteNote(notePath: string): Promise<void>;
  }

  interface AvakPlaybackHighlighterLike {
    invalidateNote(notePath?: string): void;
    clear(): void;
    update(notePath: string, currentSec: number, mediaDurationSec?: number, sectionKey?: string): void;
  }

  interface AvakMiniPlayerOpenOptions {
    file?: string;
    localPath?: string;
    directUrl?: string;
    sid?: string;
    time?: number;
    title?: string;
    notePath?: string;
    sectionKey?: string;
    fromFrontmatter?: boolean;
    autoPlay?: boolean;
    openChooser?: boolean;
    reviewMode?: boolean;
  }

  interface AvakMiniPlayerLike {
    isOpen: boolean;
    mediaEl: HTMLMediaElement | null;
    currentNotePath: string;
    hasLoadedMedia(): boolean;
    getCurrentSeconds(): number;
    syncHlBtnLabel?(): void;
    openAndPlay(opts: AvakMiniPlayerOpenOptions): void;
    close(): void;
  }

  interface AvakEmbeddedAudioManagerLike {
    isEnabled(): boolean;
    syncState(): void;
    refresh(): void;
    pauseAll?(exceptMedia?: HTMLMediaElement | null): void;
    scheduleScan(root?: Document | HTMLElement): void;
    scanContainer(container: HTMLElement | Document, explicitSourcePath?: string): void;
    applySubtitleSettings(): void;
    dispose(): void;
  }

  interface AvakInlineRecorderLike {
    isListening: boolean;
    isBusy: boolean;
    suppressed: boolean;
    micButton: HTMLButtonElement | null;
    toolbar: HTMLDivElement | null;
    target: AvakEditorTarget;
    recordAudio: boolean;
    language: string;
    uiLanguage: string;
    fa: boolean;
    t: AvakUiText;
    directMode: boolean;
    workEverywhere: boolean;
    micPosition: string;
    options: Record<string, unknown>;
    setSuppressed(hidden: boolean): void;
    positionMicButton?(): void;
    open(): boolean | void;
    startRecording(): Promise<void>;
    confirmRecording(): Promise<void>;
    dismiss(): Promise<void>;
    close(): void;
  }

  interface AvakCoordinatorLike {
    readRemoteLock(): AvakRemoteLock | null;
    markActive(kind: string): void;
    markIdle(): void;
    requestRemoteStop(remoteLock: AvakRemoteLock): Promise<void>;
    dispose(): void;
  }

  interface AvakPublicApi {
    version: number;
    isRecording(): boolean;
    isRecorderOpen(): boolean;
    getState(): string;
    getSettings(): AvakSettings;
    getLanguages(): Array<{ code: string; labelFa: string; labelEn: string; modelId: string }>;
    calendar: {
      getApi(): PersianCalendarApi | null;
      getDateTokens(date?: Date, opts?: { calendarType?: string; usePersianNumbers?: boolean; hijriBasis?: string }): AvakDateTokens;
      buildFrontmatter(meta?: Record<string, unknown>): string;
    };
    startRecording(options?: AvakApiStartOptions): Promise<void>;
    stopRecording(options?: AvakApiStopOptions): Promise<AvakStopResult | null>;
    cancelRecording(): Promise<void>;
    toggleRecording(options?: AvakApiStartOptions & AvakApiStopOptions): Promise<AvakStopResult | null>;
    dictate(options?: AvakDictationOptions): Promise<string | null>;
    attachToInput(inputEl: HTMLElement, options?: AvakAttachInputOptions): AvakAttachInputController;
    openRecorder(options?: Record<string, unknown>): void;
    closeRecorder(): Promise<void>;
    openFileTranscriber(): void;
    transcribeFile(file: File, options?: AvakApiFileOptions): Promise<string>;
    transcribeVaultFile(fileOrPath: TFile | string, options?: AvakApiFileOptions): Promise<string>;
    openBatchTranscriber(options?: Record<string, unknown>): void;
    transcribeFiles(files: Iterable<File>, options?: AvakApiBatchFileOptions): Promise<Record<string, unknown>>;
    transcribeVaultFiles(filesOrPaths: Iterable<TFile | string>, options?: AvakApiBatchFileOptions): Promise<Record<string, unknown>>;
    cancelFileTranscription(): void;
    on(eventName: string, callback: (...args: unknown[]) => unknown): () => void;
    playAudioAt(filePath: string, seconds?: number, title?: string): void;
    shiftTimestamps(text: string, deltaSec: number): string;
    shiftTimestampsInActiveNote(deltaSec: number): number;
    stripTimestamps(text: string): string;
    stripTimestampsInActiveNote(): number;
    releaseMemory(): Promise<void>;
    insertAtCursor(text: string): boolean;
  }

  interface AvakSettingTabLike extends PluginSettingTab {
    app: App;
    plugin: AvakPluginLike;
    activeTab: string;
    fmMoreVarsOpen: boolean;
    _panelRenderSeq: number;
    renderActiveTabPanel(preserveScroll?: boolean): Promise<void>;
  }

  interface AvakPluginLike extends Plugin {
    app: App;
    manifest: PluginManifest;
    settings: AvakSettings;
    api: AvakPublicApi;
    engine: AvakTinyAsrEngineLike;
    modelManager: AvakModelManagerLike;
    recognition: AvakRecognitionManagerLike;
    timingStore: AvakTimingStoreLike;
    playbackHighlighter: AvakPlaybackHighlighterLike;
    miniPlayer: AvakMiniPlayerLike;
    embeddedAudioManager: AvakEmbeddedAudioManagerLike;
    inlineRecorder: AvakInlineRecorderLike | null;
    coordinator: AvakCoordinatorLike;
    historyFileMap: Map<string, File>;
    sessionMediaMap: Map<string, AvakSessionMedia>;
    noteMediaMap: Map<string, AvakMediaMeta>;
    noteSectionMediaMap: Map<string, Map<string, AvakMediaMeta>>;
    manualNoteMediaMap: Map<string, AvakMediaMeta>;
    lastAudioSession: AvakLastAudioSession | null;
    lastFocusedDomEl: HTMLElement | null;
    _folderFilterVersion: number;
    _changelogCache?: Record<string, AvakChangelogEntry[]>;
    saveSettings(): Promise<void>;
    syncRecognitionConfig(): void;
    beginApiSession(): void;
    endApiSession(): void;
    markApiContainer(el: Element | null): void;
    isPathAllowed(notePath?: string): boolean;
    guardFolderAllowed(notePath?: string, notify?: boolean): boolean;
    refreshFolderFilterState(forceRebuildMedia?: boolean): void;
    syncEmbeddedAudioPlayerState(): void;
    syncMobileToolbarButton(syncNativeConfig?: boolean): void;
    openWhatsNewModal(options?: AvakWhatsNewOptions): void;
    toggleOrOpenRecorder(options?: Record<string, unknown>): Promise<void>;
    openFileTranscriber(options?: Record<string, unknown>): Promise<void>;
    openAudioPlayerAt(filePath: string, seconds?: number, title?: string): void;
    playTimestampFromNote(seconds: number, notePath?: string, context?: AvakSectionContext | null): void;
    insertTimestampAtCursor(seconds: number, explicitEditor?: Editor | null, optionalLabel?: string): boolean;
    shiftTimestampsInActiveNote(deltaSec: number, explicitEditor?: Editor | null): number;
    stripTimestampsInActiveNote(explicitEditor?: Editor | null): number;
    bindAudioToNote(notePath: string, meta?: AvakMediaMeta): void;
    bindSectionAudioToNote(notePath: string, sectionTitle: string, meta?: AvakMediaMeta): void;
    setManualAudioForNote(notePath: string, meta?: AvakMediaMeta): void;
    saveWordTimingsForNote(notePath: string, tuples: AvakWordTuple[], options?: { merge?: boolean; sectionKey?: string }): Promise<void>;
    rememberAudioSession(file: File, selectedRange?: AvakFileRange | null, includeTimestamps?: boolean, addAudioToFrontmatter?: boolean, copyFileToVault?: boolean): AvakLastAudioSession | null;
    registerSessionMedia(file: File): string;
    recordFileHistory(file: File, extra?: Record<string, unknown>): AvakHistoryEntry | null;
    loadFileFromHistoryEntry(entry: AvakHistoryEntry): Promise<File | null>;
    removeFileHistoryItem(id: string): Promise<void>;
    clearFileHistory(): Promise<void>;
    openSyncFileMenu(evt: Event | null, notePath?: string, mediaDurationSec?: number): void;
  }
}

export {};
