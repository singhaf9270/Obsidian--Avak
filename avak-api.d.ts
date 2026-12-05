/** Public Avak API. Obtain it from app.plugins.plugins["voice-type"]?.api. */
export type AvakDictationState = "recording" | "idle";

export interface AvakDictationResult {
  text: string;
  savedAudio: { mode: "vault" | "download"; path: string } | null;
  savedNotePath: string | null;
}

export interface AvakDictationOptions {
  target?: HTMLInputElement | HTMLTextAreaElement;
  language?: string;
  recordAudio?: boolean;
  audioFolder?: string;
  onTranscript?: (text: string, parts?: { committed: string; partial: string }) => void;
  onStateChange?: (state: AvakDictationState) => void;
  onStatus?: (status: string) => void;
  onDownloadProgress?: (progress: unknown) => void;
  onVolume?: (volume: number) => void;
  onDurationTick?: (seconds: number) => void;
  onError?: (error: string | Error) => void;
}

export interface AvakAttachOptions extends Omit<AvakDictationOptions, "target"> {
  button?: HTMLButtonElement;
  buttonText?: string;
  stopButtonText?: string;
  title?: string;
  stopTitle?: string;
}

export interface AvakInputController {
  readonly button: HTMLButtonElement;
  start(): Promise<boolean>;
  stop(): Promise<AvakDictationResult | null>;
  cancel(): Promise<void>;
  destroy(): void;
}

export interface AvakApi {
  readonly version: number;
  isRecording(): boolean;
  getState(): string;
  getSettings(): Record<string, unknown>;
  startDictation(options?: AvakDictationOptions): Promise<boolean>;
  stopDictation(options?: { audioFolder?: string }): Promise<AvakDictationResult | null>;
  cancelDictation(): Promise<void>;
  attachToInput(
    element: HTMLInputElement | HTMLTextAreaElement,
    options?: AvakAttachOptions
  ): AvakInputController;
  startRecording(options?: AvakDictationOptions & { liveInsert?: boolean }): Promise<void>;
  stopRecording(options?: { audioFolder?: string }): Promise<AvakDictationResult | null>;
  cancelRecording(): Promise<void>;
  transcribeFile(file: File | Blob, options?: {
    language?: string;
    range?: { start: number; end: number } | null;
    onStatus?: (status: string) => void;
    onDownloadProgress?: (progress: unknown) => void;
    onProgress?: (progress: unknown) => void;
    onTranscript?: (text: string) => void;
    onError?: (error: string | Error) => void;
  }): Promise<unknown>;
  cancelFileTranscription(): void;
  releaseMemory(): Promise<void>;
  insertAtCursor(text: string): boolean;
}

declare module "obsidian" {
  interface App {
    plugins: {
      plugins: Record<string, { api?: AvakApi } | undefined>;
    };
  }
}
