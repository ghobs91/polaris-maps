import { storage } from '../storage/mmkv';

export type GoogleImportGuideStep = 1 | 2 | 3 | 4;

export interface GoogleImportGuideState {
  step: GoogleImportGuideStep;
  selectedMapsConfirmed: boolean;
  exportToDriveStarted: boolean;
  exportStartedAt: number | null;
  updatedAt: number;
}

export const GOOGLE_IMPORT_GUIDE_STORAGE_KEY = 'google-import.guide.v1';

export const DEFAULT_GOOGLE_IMPORT_GUIDE_STATE: GoogleImportGuideState = {
  step: 1,
  selectedMapsConfirmed: false,
  exportToDriveStarted: false,
  exportStartedAt: null,
  updatedAt: 0,
};

function isStep(value: unknown): value is GoogleImportGuideStep {
  return value === 1 || value === 2 || value === 3 || value === 4;
}

/**
 * Parse persisted guide state defensively.
 *
 * The record only holds non-sensitive progress (which onboarding step the user
 * reached); corrupt or older data falls back to the first step rather than
 * trapping the user mid-flow.
 */
export function parseGuideState(raw: string | null | undefined): GoogleImportGuideState {
  if (!raw) return { ...DEFAULT_GOOGLE_IMPORT_GUIDE_STATE };
  try {
    const parsed = JSON.parse(raw) as Partial<GoogleImportGuideState> | null;
    if (!parsed || typeof parsed !== 'object') {
      return { ...DEFAULT_GOOGLE_IMPORT_GUIDE_STATE };
    }
    const exportToDriveStarted = parsed.exportToDriveStarted === true;
    let step: GoogleImportGuideStep = isStep(parsed.step) ? parsed.step : 1;
    // Steps 3 and 4 only make sense once an export was started.
    if (step > 2 && !exportToDriveStarted) step = 2;
    return {
      step,
      selectedMapsConfirmed: parsed.selectedMapsConfirmed === true || step > 1,
      exportToDriveStarted,
      exportStartedAt:
        typeof parsed.exportStartedAt === 'number' && Number.isFinite(parsed.exportStartedAt)
          ? parsed.exportStartedAt
          : null,
      updatedAt:
        typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
          ? parsed.updatedAt
          : 0,
    };
  } catch {
    return { ...DEFAULT_GOOGLE_IMPORT_GUIDE_STATE };
  }
}

export function guideStateAfterMapsSelected(
  state: GoogleImportGuideState,
  now = Date.now(),
): GoogleImportGuideState {
  return {
    ...state,
    step: 2,
    selectedMapsConfirmed: true,
    updatedAt: now,
  };
}

export function guideStateAfterExportStarted(
  state: GoogleImportGuideState,
  now = Date.now(),
): GoogleImportGuideState {
  return {
    ...state,
    step: 3,
    selectedMapsConfirmed: true,
    exportToDriveStarted: true,
    exportStartedAt: state.exportStartedAt ?? now,
    updatedAt: now,
  };
}

export function guideStateReadyToPick(
  state: GoogleImportGuideState,
  now = Date.now(),
): GoogleImportGuideState {
  return {
    ...state,
    step: 4,
    selectedMapsConfirmed: true,
    exportToDriveStarted: true,
    exportStartedAt: state.exportStartedAt ?? now,
    updatedAt: now,
  };
}

export function guideStatePreviousStep(
  state: GoogleImportGuideState,
  now = Date.now(),
): GoogleImportGuideState {
  const previous = Math.max(1, state.step - 1) as GoogleImportGuideStep;
  return { ...state, step: previous, updatedAt: now };
}

export function loadGuideState(): GoogleImportGuideState {
  try {
    return parseGuideState(storage.getString(GOOGLE_IMPORT_GUIDE_STORAGE_KEY));
  } catch {
    // MMKV is unavailable in some test / early-boot environments.
    return { ...DEFAULT_GOOGLE_IMPORT_GUIDE_STATE };
  }
}

export function saveGuideState(state: GoogleImportGuideState): void {
  try {
    storage.set(GOOGLE_IMPORT_GUIDE_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Non-critical progress state; keep the in-memory wizard usable.
  }
}

export function clearGuideState(): void {
  try {
    storage.delete(GOOGLE_IMPORT_GUIDE_STORAGE_KEY);
  } catch {
    // Non-critical progress state.
  }
}
