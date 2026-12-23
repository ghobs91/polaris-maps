jest.mock('../../src/services/storage/mmkv', () => {
  const store = new Map<string, string>();
  return {
    __store: store,
    storage: {
      getString: (key: string) => store.get(key),
      set: (key: string, value: string) => {
        store.set(key, value);
      },
      delete: (key: string) => {
        store.delete(key);
      },
    },
  };
});

import {
  DEFAULT_GOOGLE_IMPORT_GUIDE_STATE,
  GOOGLE_IMPORT_GUIDE_STORAGE_KEY,
  clearGuideState,
  guideStateAfterExportStarted,
  guideStateAfterMapsSelected,
  guideStatePreviousStep,
  guideStateReadyToPick,
  loadGuideState,
  parseGuideState,
  saveGuideState,
  type GoogleImportGuideState,
} from '../../src/services/googleImport/guidedImportState';

const { __store: store } = jest.requireMock('../../src/services/storage/mmkv') as {
  __store: Map<string, string>;
};

const base: GoogleImportGuideState = { ...DEFAULT_GOOGLE_IMPORT_GUIDE_STATE };

afterEach(() => {
  store.clear();
});

describe('guidedImportState', () => {
  it('falls back to step 1 for missing, corrupt, or incompatible data', () => {
    expect(parseGuideState(null)).toEqual(DEFAULT_GOOGLE_IMPORT_GUIDE_STATE);
    expect(parseGuideState('not json')).toEqual(DEFAULT_GOOGLE_IMPORT_GUIDE_STATE);
    expect(parseGuideState('{"step":99}')).toEqual(DEFAULT_GOOGLE_IMPORT_GUIDE_STATE);
    expect(parseGuideState('{"step":4,"exportToDriveStarted":false}')).toMatchObject({
      step: 2,
      exportToDriveStarted: false,
    });
  });

  it('advances through the four takeout steps and preserves timestamps', () => {
    const step2 = guideStateAfterMapsSelected(base, 1000);
    expect(step2).toMatchObject({
      step: 2,
      selectedMapsConfirmed: true,
      exportToDriveStarted: false,
      updatedAt: 1000,
    });

    const step3 = guideStateAfterExportStarted(step2, 2000);
    expect(step3).toMatchObject({
      step: 3,
      exportToDriveStarted: true,
      exportStartedAt: 2000,
      updatedAt: 2000,
    });

    const step4 = guideStateReadyToPick(step3, 3000);
    expect(step4).toMatchObject({
      step: 4,
      exportStartedAt: 2000,
      updatedAt: 3000,
    });

    const back = guideStatePreviousStep(step4, 4000);
    expect(back).toMatchObject({
      step: 3,
      exportToDriveStarted: true,
      updatedAt: 4000,
    });
    expect(guideStatePreviousStep(step2, 5000).step).toBe(1);
    expect(guideStatePreviousStep(base, 6000).step).toBe(1);
  });

  it('persists, reloads, and clears non-sensitive progress', () => {
    const step3 = guideStateAfterExportStarted(guideStateAfterMapsSelected(base, 1000), 2000);
    saveGuideState(step3);
    expect(store.get(GOOGLE_IMPORT_GUIDE_STORAGE_KEY)).toContain('"step":3');
    expect(loadGuideState()).toEqual(step3);

    clearGuideState();
    expect(loadGuideState()).toEqual(DEFAULT_GOOGLE_IMPORT_GUIDE_STATE);
  });
});
