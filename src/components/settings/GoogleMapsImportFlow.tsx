import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  Linking,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';

import { Button } from '../common';
import { spacing, typography, borderRadius } from '../../constants/theme';
import { useTheme } from '../../contexts/ThemeContext';
import { usePlaceListStore } from '../../stores/placeListStore';
import type {
  ImportBatchRecord,
  ImportCandidate,
  ImportMergeStrategy,
  GoogleImportSource,
} from '../../services/googleImport/types';
import {
  parseImportFile,
  parseTakeoutZip,
  parseTakeoutZipParts,
} from '../../services/googleImport/fileImport';
import {
  ImportCancelledError,
  resolveCandidateCoordinates,
} from '../../services/googleImport/coordinateResolver';
import { isValidLatLng } from '../../services/googleImport/coords';
import {
  applyImportPlan,
  planImport,
  undoImportBatch,
} from '../../services/googleImport/importPipeline';
import { getLastImportBatch } from '../../services/googleImport/batchStore';
import {
  authorizeGoogleDriveFilePick,
  downloadGoogleDrivePick,
  getGoogleDriveImportConfigurationStatus,
} from '../../services/googleImport/googleDrive';
import {
  GoogleAuthCancelledError,
  authorizeGoogleImport,
} from '../../services/googleImport/googleOAuth';
import {
  createGooglePortabilityClient,
  getGoogleImportConfigurationStatus,
  runGooglePortabilityImport,
} from '../../services/googleImport/portabilityClient';
import { getAllowedGoogleImportScopes } from '../../services/googleImport/scopeGuard';
import { resolveGoogleDataPortabilityAvailability } from '../../services/googleImport/dataPortabilityAvailability';
import {
  DEFAULT_GOOGLE_IMPORT_GUIDE_STATE,
  clearGuideState,
  guideStateAfterExportStarted,
  guideStateAfterMapsSelected,
  guideStatePreviousStep,
  guideStateReadyToPick,
  loadGuideState,
  saveGuideState,
  type GoogleImportGuideState,
} from '../../services/googleImport/guidedImportState';

type Phase =
  | 'source'
  | 'authorizing'
  | 'portability'
  | 'reading'
  | 'resolving'
  | 'preview'
  | 'summary';

const TAKEOUT_URL = 'https://takeout.google.com/';
const GMAIL_URL = 'https://mail.google.com/';
const DRIVE_URL = 'https://drive.google.com/drive/my-drive';

const STRATEGIES: {
  value: ImportMergeStrategy;
  label: string;
  hint: string;
  icon: keyof typeof Ionicons.glyphMap;
}[] = [
  {
    value: 'skipDuplicates',
    label: 'Skip duplicates',
    hint: 'Keep existing places',
    icon: 'play-skip-forward-outline',
  },
  {
    value: 'mergeNotesAndReviews',
    label: 'Merge',
    hint: 'Combine notes & reviews',
    icon: 'git-merge-outline',
  },
  {
    value: 'overwrite',
    label: 'Overwrite',
    hint: 'Use imported details',
    icon: 'refresh-outline',
  },
];

function parseManualCoords(input: string): { lat: number; lng: number } | null {
  const match = input.trim().match(/^(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)$/);
  if (!match) return null;
  const lat = Number(match[1]);
  const lng = Number(match[2]);
  if (!isValidLatLng(lat, lng)) return null;
  return { lat, lng };
}

/**
 * One-time Google Maps migration flow.
 *
 * Primary path: Google Drive delivery. The user exports Google Takeout to
 * Drive, then picks that archive with Google's Picker (`drive.file` scope).
 * Fallback: on-device Takeout ZIP / Saved CSV / GeoJSON file import.
 */
export function GoogleMapsImportFlow() {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const lists = usePlaceListStore((s) => s.lists);

  const [phase, setPhase] = useState<Phase>('source');
  const [authMode, setAuthMode] = useState<'drive' | 'portability' | null>(null);
  const [portabilityText, setPortabilityText] = useState<string | null>(null);
  const [source, setSource] = useState<GoogleImportSource>('takeout_zip');
  const [candidates, setCandidates] = useState<ImportCandidate[]>([]);
  const [strategy, setStrategy] = useState<ImportMergeStrategy>('skipDuplicates');
  const [targetListId, setTargetListId] = useState<string | undefined>(undefined);
  const [newListName, setNewListName] = useState('Google Maps Import');
  const [preserveSourceLists, setPreserveSourceLists] = useState(true);
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [batch, setBatch] = useState<ImportBatchRecord | null>(null);
  const [pinInputs, setPinInputs] = useState<Record<string, string>>({});
  const [guide, setGuide] = useState<GoogleImportGuideState>(() => loadGuideState());
  const [showWhy, setShowWhy] = useState(false);
  const [returnedFromBrowser, setReturnedFromBrowser] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const appStateRef = useRef(AppState.currentState);
  const leftForExternalRef = useRef(false);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextState) => {
      const previousState = appStateRef.current;
      appStateRef.current = nextState;
      if (
        (previousState === 'background' || previousState === 'inactive') &&
        nextState === 'active' &&
        leftForExternalRef.current
      ) {
        leftForExternalRef.current = false;
        setReturnedFromBrowser(true);
      }
    });
    return () => subscription.remove();
  }, []);

  const lastBatch = useMemo(() => getLastImportBatch(), [phase, batch]);
  const driveConfig = useMemo(() => getGoogleDriveImportConfigurationStatus(), [phase, batch]);
  const portabilityConfig = useMemo(() => getGoogleImportConfigurationStatus(), [phase, batch]);
  const portabilityAvailability = useMemo(() => resolveGoogleDataPortabilityAvailability(), []);
  const showConnectGoogle = portabilityAvailability.available && portabilityConfig.ready;
  const portabilityCategories = portabilityConfig.categories;
  const sourceListNames = useMemo(() => {
    const names: string[] = [];
    const seen = new Set<string>();
    for (const candidate of candidates) {
      const name = candidate.sourceListName?.trim();
      if (!name) continue;
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      names.push(name);
    }
    return names;
  }, [candidates]);
  const preserveActive = preserveSourceLists && sourceListNames.length > 0;

  const plan = useMemo(
    () =>
      planImport({
        candidates,
        lists,
        source,
        strategy,
        targetListId,
        targetListName: targetListId
          ? (lists.find((list) => list.id === targetListId)?.name ?? newListName)
          : newListName,
        preserveSourceLists: preserveActive,
      }),
    [candidates, lists, source, strategy, targetListId, newListName, preserveActive],
  );

  const resetFlowState = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setAuthMode(null);
    setPortabilityText(null);
    setCandidates([]);
    setError(null);
    setNotice(null);
    setProgress({ done: 0, total: 0 });
    setPinInputs({});
    setPreserveSourceLists(true);
  }, []);

  const applyGuideState = useCallback((next: GoogleImportGuideState) => {
    saveGuideState(next);
    setGuide(next);
  }, []);

  const handleGuideMapsSelected = useCallback(() => {
    setError(null);
    setNotice(null);
    setReturnedFromBrowser(false);
    applyGuideState(guideStateAfterMapsSelected(guide, Date.now()));
  }, [applyGuideState, guide]);

  const handleGuideExportStarted = useCallback(() => {
    setError(null);
    setNotice(null);
    setReturnedFromBrowser(false);
    applyGuideState(guideStateAfterExportStarted(guide, Date.now()));
  }, [applyGuideState, guide]);

  const handleGuideExportReady = useCallback(() => {
    setError(null);
    setNotice(null);
    setReturnedFromBrowser(false);
    applyGuideState(guideStateReadyToPick(guide, Date.now()));
  }, [applyGuideState, guide]);

  const handleGuideBack = useCallback(() => {
    setError(null);
    setNotice(null);
    setReturnedFromBrowser(false);
    applyGuideState(guideStatePreviousStep(guide, Date.now()));
  }, [applyGuideState, guide]);

  const openExternalUrl = useCallback(async (url: string) => {
    leftForExternalRef.current = true;
    setReturnedFromBrowser(false);
    try {
      await Linking.openURL(url);
    } catch {
      leftForExternalRef.current = false;
      setError('Could not open the link. Check your connection and try again.');
    }
  }, []);

  const resolveAndPreview = useCallback(
    async (nextSource: GoogleImportSource, parsedCandidates: ImportCandidate[]) => {
      if (parsedCandidates.length === 0) {
        setError('No places or reviews found. Try another Takeout file.');
        setPhase('source');
        return;
      }
      const controller = new AbortController();
      abortRef.current = controller;
      setSource(nextSource);
      setError(null);
      setPhase('resolving');
      setProgress({ done: 0, total: parsedCandidates.length });
      try {
        const resolved = await resolveCandidateCoordinates(parsedCandidates, {
          signal: controller.signal,
          onProgress: (done, total) => setProgress({ done, total }),
        });
        if (controller.signal.aborted) throw new ImportCancelledError();
        setCandidates(resolved);
        setPhase('preview');
      } catch (e) {
        if (e instanceof ImportCancelledError) {
          setNotice('Import cancelled. Nothing was saved.');
        } else {
          setError((e as Error).message || 'Could not resolve place coordinates.');
        }
        setPhase('source');
      } finally {
        abortRef.current = null;
      }
    },
    [],
  );

  const handlePickFile = useCallback(async () => {
    setError(null);
    setNotice(null);
    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: [
          'application/zip',
          'application/x-zip-compressed',
          'text/csv',
          'text/comma-separated-values',
          'application/json',
          'application/geo+json',
          'public.data',
        ],
        copyToCacheDirectory: true,
      });
      if (result.canceled || !result.assets?.[0]) return;
      const asset = result.assets[0];
      setPhase('reading');
      setNotice('Reading file on-device…');
      const base64 = await FileSystem.readAsStringAsync(asset.uri, {
        encoding: FileSystem.EncodingType.Base64,
      });
      const parsed = parseImportFile({ filename: asset.name ?? 'import.txt', base64 });
      await resolveAndPreview(parsed.source, parsed.candidates);
    } catch (e) {
      setError((e as Error).message || 'Could not read that file.');
      setPhase('source');
    }
  }, [resolveAndPreview]);

  const showSetupHelp = useCallback(() => {
    const lines = [
      'App (.env before build):',
      'EXPO_PUBLIC_GOOGLE_OAUTH_CLIENT_ID=<iOS client id>',
      'EXPO_PUBLIC_GOOGLE_IMPORT_API_URL=<worker URL>',
      'EXPO_PUBLIC_GOOGLE_DRIVE_SCOPE_ALLOWLIST=https://www.googleapis.com/auth/drive.file',
      '',
      'Google Cloud:',
      'Enable Google Picker API + Google Drive API and add the drive.file scope to the OAuth consent screen.',
      '',
      'Or choose a Takeout file below — no setup needed.',
    ];
    Alert.alert('Set up Google Drive import', lines.join('\n'));
  }, []);
  const handleDrivePick = useCallback(async () => {
    const current = getGoogleDriveImportConfigurationStatus();
    if (!current.ready) {
      setError(current.reason ?? 'Google Drive import is not configured in this build.');
      return;
    }
    resetFlowState();
    const controller = new AbortController();
    abortRef.current = controller;
    setAuthMode('drive');
    setPhase('authorizing');
    try {
      const pick = await authorizeGoogleDriveFilePick();
      if (controller.signal.aborted) throw new ImportCancelledError();
      setPhase('reading');
      setNotice('Downloading and reading your Drive archive on-device…');
      const { bytes } = await downloadGoogleDrivePick({
        code: pick.code,
        redirectUri: pick.redirectUri,
        codeVerifier: pick.codeVerifier,
        fileId: pick.fileId,
        signal: controller.signal,
      });
      if (controller.signal.aborted) throw new ImportCancelledError();
      const parsed = parseTakeoutZip(bytes, 'google_drive');
      abortRef.current = null;
      await resolveAndPreview(parsed.source, parsed.candidates);
    } catch (e) {
      abortRef.current = null;
      if (controller.signal.aborted || e instanceof ImportCancelledError) {
        setNotice('Import cancelled. Nothing was saved.');
      } else if (e instanceof GoogleAuthCancelledError) {
        setNotice('Google Drive picker closed. Search for “takeout” and try again.');
      } else {
        setError(
          (e as Error).message ||
            'Google Drive import failed. You can choose a Takeout file instead.',
        );
      }
      setPhase('source');
    }
  }, [resetFlowState, resolveAndPreview]);

  const handleConnectGoogle = useCallback(async () => {
    const current = getGoogleImportConfigurationStatus();
    if (!current.ready) {
      setError(current.reason ?? 'Google Data Portability import is not configured in this build.');
      return;
    }
    resetFlowState();
    const controller = new AbortController();
    abortRef.current = controller;
    setAuthMode('portability');
    setPhase('authorizing');
    try {
      const scopes = getAllowedGoogleImportScopes();
      const auth = await authorizeGoogleImport(scopes);
      if (controller.signal.aborted) throw new ImportCancelledError();
      setPhase('portability');
      setPortabilityText('Starting your Google export…');
      setNotice('Keep Polaris open while Google prepares a one-time copy of your Maps data.');
      const client = createGooglePortabilityClient();
      const run = await runGooglePortabilityImport(
        client,
        {
          code: auth.code,
          codeVerifier: auth.codeVerifier,
          redirectUri: auth.redirectUri,
          scopes: [...auth.scopes],
        },
        {
          signal: controller.signal,
          onUpdate: (status) => {
            if (status.state === 'COMPLETE') {
              setPortabilityText('Downloading your Google export…');
            } else if (status.state === 'IN_PROGRESS') {
              setPortabilityText('Google is preparing your export…');
            } else if (status.state === 'FAILED') {
              setPortabilityText(status.message ?? 'Google could not prepare your export.');
            }
          },
        },
      );
      if (controller.signal.aborted) throw new ImportCancelledError();
      if (run.status.state === 'CANCELLED') {
        setNotice('Import cancelled. Your Google authorization was reset and nothing was saved.');
        setPhase('source');
        return;
      }
      if (run.status.state !== 'COMPLETE') {
        throw new Error(
          run.status.message ??
            'Google could not prepare your export. You can use the Drive / Takeout route instead.',
        );
      }
      if (run.archives.length === 0) {
        throw new Error('Google returned an empty export. Try the Drive / Takeout route instead.');
      }
      setPhase('reading');
      setNotice('Reading your Google export on-device…');
      const parsed = parseTakeoutZipParts(run.archives, 'google_portability');
      abortRef.current = null;
      await resolveAndPreview(parsed.source, parsed.candidates);
    } catch (e) {
      abortRef.current = null;
      if (controller.signal.aborted || e instanceof ImportCancelledError) {
        setNotice('Import cancelled. Your Google authorization was reset and nothing was saved.');
      } else if (e instanceof GoogleAuthCancelledError) {
        setNotice('Google sign-in closed. Nothing was saved.');
      } else {
        setError(
          (e as Error).message ||
            'Google import failed. You can use the Drive / Takeout route instead.',
        );
      }
      setPhase('source');
    }
  }, [resetFlowState, resolveAndPreview]);

  const handleCancelWork = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const handleApplyPin = useCallback(
    (candidateId: string) => {
      const parsed = parseManualCoords(pinInputs[candidateId] ?? '');
      if (!parsed) {
        setError('Enter coordinates as "lat, lng" (for example 37.7749, -122.4194).');
        return;
      }
      setError(null);
      setCandidates((current) =>
        current.map((candidate) =>
          candidate.id === candidateId
            ? { ...candidate, lat: parsed.lat, lng: parsed.lng, needsReview: false }
            : candidate,
        ),
      );
    },
    [pinInputs],
  );

  const handleSkipCandidate = useCallback((candidateId: string) => {
    setCandidates((current) => current.filter((candidate) => candidate.id !== candidateId));
  }, []);

  const handleApply = useCallback(() => {
    const record = applyImportPlan(plan);
    setBatch(record);
    setPhase('summary');
    setNotice(null);
  }, [plan]);

  const handleUndo = useCallback((batchId: string) => {
    const undone = undoImportBatch(batchId);
    setBatch(null);
    setCandidates([]);
    setPhase('source');
    setNotice(undone ? 'Last import was undone.' : 'That import could not be undone.');
  }, []);

  const handleStartOver = useCallback(() => {
    resetFlowState();
    setBatch(null);
    setPhase('source');
  }, [resetFlowState]);

  const handleFinish = useCallback(() => {
    clearGuideState();
    setGuide({ ...DEFAULT_GOOGLE_IMPORT_GUIDE_STATE });
    resetFlowState();
    setBatch(null);
    setPhase('source');
  }, [resetFlowState]);

  const renderChecklist = (items: string[]) => (
    <View style={styles.checklist}>
      {items.map((item) => (
        <View key={item} style={styles.checkRow}>
          <View style={styles.checkIcon}>
            <Ionicons name="checkmark" size={13} color="#FFFFFF" />
          </View>
          <Text style={styles.checkText}>{item}</Text>
        </View>
      ))}
    </View>
  );

  const busy =
    phase === 'authorizing' ||
    phase === 'portability' ||
    phase === 'reading' ||
    phase === 'resolving';
  const importableCount = plan.counts.imported + plan.counts.merged;

  const resolveLabel =
    phase === 'authorizing'
      ? authMode === 'portability'
        ? 'Sign in with Google'
        : 'Choose your archive in Google Drive'
      : phase === 'portability'
        ? 'Preparing your Google export'
        : phase === 'reading'
          ? authMode === 'portability'
            ? 'Reading your Google export'
            : 'Downloading your Drive archive'
          : 'Finding place locations';
  const resolveSub =
    phase === 'portability'
      ? (portabilityText ?? 'Google is preparing your export…')
      : phase === 'reading'
        ? authMode === 'portability'
          ? 'Parsing on-device — nothing is stored'
          : 'Reading and parsing on-device'
        : phase === 'resolving'
          ? `${progress.done} of ${progress.total} places checked`
          : authMode === 'portability'
            ? 'Approve sharing your Google Maps data with Polaris'
            : 'Sign in, then pick your Takeout ZIP';

  return (
    <ScrollView
      style={styles.screen}
      contentContainerStyle={styles.content}
      keyboardShouldPersistTaps="handled"
    >
      {phase === 'source' && (
        <>
          <View style={styles.hero}>
            <View style={styles.heroIcon}>
              <Ionicons name="logo-google" size={26} color="#FFFFFF" />
            </View>
            <View style={styles.flex}>
              <Text style={styles.title}>Import from Google Maps</Text>
              <Text style={styles.body}>Saved lists, places & reviews — guided and on-device.</Text>
            </View>
          </View>

          {notice ? <Text style={styles.notice}>{notice}</Text> : null}
          {error ? <Text style={styles.error}>{error}</Text> : null}

          {showConnectGoogle ? (
            <>
              <View style={styles.primaryCard}>
                <View style={styles.cardHeader}>
                  <View style={styles.connectTitleRow}>
                    <View style={styles.connectIcon}>
                      <Ionicons name="logo-google" size={20} color="#FFFFFF" />
                    </View>
                    <Text style={styles.cardTitle}>Connect Google</Text>
                  </View>
                  <View style={styles.recommendedPill}>
                    <Text style={styles.recommendedText}>FASTEST</Text>
                  </View>
                </View>
                <Text style={styles.body}>
                  {portabilityCategories.reviews && portabilityCategories.savedLists
                    ? 'Bring in your Google Maps reviews and saved lists directly — no Takeout steps.'
                    : portabilityCategories.reviews
                      ? 'Bring in your Google Maps reviews directly — no Takeout steps.'
                      : 'Bring in your Google Maps saved lists directly — no Takeout steps.'}
                </Text>
                <View style={styles.scopeRow}>
                  {portabilityCategories.reviews ? (
                    <View style={styles.scopeChip}>
                      <Ionicons name="star-outline" size={13} color={colors.primary} />
                      <Text style={styles.scopeChipText}>Reviews & ratings</Text>
                    </View>
                  ) : null}
                  {portabilityCategories.savedLists ? (
                    <View style={styles.scopeChip}>
                      <Ionicons name="bookmark-outline" size={13} color={colors.primary} />
                      <Text style={styles.scopeChipText}>Saved lists & places</Text>
                    </View>
                  ) : null}
                </View>
                <Button title="Connect Google" onPress={() => void handleConnectGoogle()} />
                <View style={styles.privacyRow}>
                  <Ionicons name="shield-checkmark-outline" size={14} color={colors.primary} />
                  <Text style={styles.privacyText}>
                    Google sends a one-time copy. Polaris never stores your Google sign-in tokens.
                  </Text>
                </View>
              </View>
              <Text style={styles.sectionLabel}>Or use Google Drive / Takeout</Text>
            </>
          ) : null}

          <View style={styles.wizardCard}>
            <View style={styles.wizardHeader}>
              <View style={styles.stepPill}>
                <Text style={styles.stepPillText}>STEP {guide.step} OF 4</Text>
              </View>
              <Pressable
                onPress={() => setShowWhy((value) => !value)}
                hitSlop={8}
                accessibilityRole="button"
              >
                <Text style={styles.whyButtonText}>Why Takeout?</Text>
              </Pressable>
            </View>

            <View style={styles.segmentRow}>
              {[1, 2, 3, 4].map((stepNumber) => (
                <View
                  key={stepNumber}
                  style={[styles.segment, stepNumber <= guide.step && styles.segmentActive]}
                />
              ))}
            </View>

            {showWhy ? (
              <Text style={styles.whyText}>
                Prefer no Google sign-in? Takeout builds one ZIP; Drive delivery lets you pick just
                that file, and Polaris imports it on-device.
              </Text>
            ) : null}

            {returnedFromBrowser ? (
              <View style={styles.returnBanner}>
                <View style={styles.returnBannerIcon}>
                  <Ionicons name="checkmark-circle-outline" size={18} color={colors.primary} />
                </View>
                <View style={styles.flex}>
                  <Text style={styles.returnBannerTitle}>Welcome back</Text>
                  <Text style={styles.returnBannerText}>
                    {guide.step === 1
                      ? 'Tap “I’ve selected Maps” when you’re done in Takeout.'
                      : guide.step === 3
                        ? 'If Google’s email arrived, you’re ready to pick the ZIP.'
                        : 'Continue where you left off.'}
                  </Text>
                </View>
                <Pressable
                  onPress={() => setReturnedFromBrowser(false)}
                  hitSlop={10}
                  accessibilityRole="button"
                  accessibilityLabel="Dismiss"
                >
                  <Ionicons name="close" size={18} color={colors.textSecondary} />
                </Pressable>
              </View>
            ) : null}

            {guide.step === 1 && (
              <>
                <View style={styles.wizardTitleRow}>
                  <View style={styles.wizardStepIcon}>
                    <Ionicons name="list-outline" size={20} color={colors.primary} />
                  </View>
                  <Text style={styles.wizardTitle}>Choose Maps data in Takeout</Text>
                </View>
                <Text style={styles.body}>
                  We’ll open Google Takeout. You choose exactly what to include — nothing is sent to
                  Polaris until you pick the finished ZIP.
                </Text>
                {renderChecklist([
                  'Tap “Deselect all”',
                  'Select Maps (saved lists & reviews)',
                  'Tap “Next step”',
                ])}
                <Button
                  title="Open Google Takeout"
                  onPress={() => void openExternalUrl(TAKEOUT_URL)}
                />
                <Button
                  title="I’ve selected Maps — Next"
                  onPress={handleGuideMapsSelected}
                  variant="outline"
                />
                <Text style={styles.hint}>
                  Already have a Takeout ZIP? Use the file option below.
                </Text>
              </>
            )}

            {guide.step === 2 && (
              <>
                <View style={styles.wizardTitleRow}>
                  <View style={styles.wizardStepIcon}>
                    <Ionicons name="cloud-outline" size={20} color={colors.primary} />
                  </View>
                  <Text style={styles.wizardTitle}>Save the ZIP to Google Drive</Text>
                </View>
                <Text style={styles.body}>
                  On the Takeout page, choose Drive delivery so Polaris can ask you to pick just
                  that file later.
                </Text>
                {renderChecklist([
                  'Delivery method → Add to Drive',
                  'Frequency → Export once',
                  'File type & size → .zip (default)',
                  'Tap “Create export”',
                ])}
                <Button title="I started the export — Next" onPress={handleGuideExportStarted} />
                <Button
                  title="Reopen Google Takeout"
                  onPress={() => void openExternalUrl(TAKEOUT_URL)}
                  variant="outline"
                  size="sm"
                />
                <Pressable
                  onPress={handleGuideBack}
                  style={styles.wizardBack}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel="Previous step"
                >
                  <Ionicons name="arrow-back" size={16} color={colors.textSecondary} />
                  <Text style={styles.wizardBackText}>Previous step</Text>
                </Pressable>
              </>
            )}

            {guide.step === 3 && (
              <>
                <View style={styles.wizardTitleRow}>
                  <View style={styles.wizardStepIcon}>
                    <Ionicons name="mail-outline" size={20} color={colors.primary} />
                  </View>
                  <Text style={styles.wizardTitle}>Wait for Google’s email</Text>
                </View>
                <Text style={styles.body}>
                  Google builds your archive in the background. You’ll get an email when it’s ready
                  — often within minutes, sometimes longer.
                </Text>
                <View style={styles.waitBox}>
                  <View style={styles.waitIcon}>
                    <Ionicons name="time-outline" size={20} color={colors.primary} />
                  </View>
                  <View style={styles.flex}>
                    <Text style={styles.rowTitle}>You can close Polaris</Text>
                    <Text style={styles.rowMeta}>
                      Your place is saved. Come back when the email arrives.
                    </Text>
                  </View>
                </View>
                {renderChecklist([
                  'Watch for “Your Google data is ready”',
                  'When it arrives, return here and tap below',
                ])}
                <Button title="Email arrived — Pick from Drive" onPress={handleGuideExportReady} />
                <View style={styles.linkRow}>
                  <View style={styles.flex}>
                    <Button
                      title="Open Gmail"
                      onPress={() => void openExternalUrl(GMAIL_URL)}
                      variant="outline"
                      size="sm"
                    />
                  </View>
                  <View style={styles.flex}>
                    <Button
                      title="Open Drive"
                      onPress={() => void openExternalUrl(DRIVE_URL)}
                      variant="outline"
                      size="sm"
                    />
                  </View>
                </View>
                <Pressable
                  onPress={handleGuideBack}
                  style={styles.wizardBack}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel="Previous step"
                >
                  <Ionicons name="arrow-back" size={16} color={colors.textSecondary} />
                  <Text style={styles.wizardBackText}>Previous step</Text>
                </Pressable>
              </>
            )}

            {guide.step === 4 && (
              <>
                <View style={styles.wizardTitleRow}>
                  <View style={styles.wizardStepIcon}>
                    <Ionicons name="folder-open-outline" size={20} color={colors.primary} />
                  </View>
                  <Text style={styles.wizardTitle}>Pick your Takeout ZIP</Text>
                </View>
                <Text style={styles.body}>
                  In Google’s file picker, search for “takeout” and choose the .zip file from the
                  email.
                </Text>
                <View style={styles.tipCard}>
                  <View style={styles.tipIcon}>
                    <Ionicons name="search-outline" size={18} color={colors.primary} />
                  </View>
                  <View style={styles.flex}>
                    <Text style={styles.rowTitle}>Search “takeout” in the picker</Text>
                    <Text style={styles.rowMeta}>The file looks like takeout-20261223T....zip</Text>
                  </View>
                </View>

                {driveConfig.ready ? (
                  <>
                    <Button
                      title="Choose ZIP from Google Drive"
                      onPress={() => void handleDrivePick()}
                    />
                    <View style={styles.privacyRow}>
                      <Ionicons name="shield-checkmark-outline" size={14} color={colors.primary} />
                      <Text style={styles.privacyText}>
                        Google only shares the file you pick. It is read on-device and never stored.
                      </Text>
                    </View>
                  </>
                ) : (
                  <View style={styles.setupBox}>
                    <View style={styles.setupRow}>
                      <Ionicons
                        name="warning-outline"
                        size={18}
                        color={colors.warning ?? '#FF9500'}
                      />
                      <Text style={styles.setupText}>
                        {driveConfig.reason ?? 'Google Drive import is not set up in this build.'}
                      </Text>
                    </View>
                    <Pressable onPress={showSetupHelp} style={styles.setupLink}>
                      <Text style={styles.setupLinkText}>Show setup steps</Text>
                      <Ionicons name="chevron-forward" size={14} color={colors.primary} />
                    </Pressable>
                  </View>
                )}
                <Pressable
                  onPress={handleGuideBack}
                  style={styles.wizardBack}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel="Previous step"
                >
                  <Ionicons name="arrow-back" size={16} color={colors.textSecondary} />
                  <Text style={styles.wizardBackText}>Previous step</Text>
                </Pressable>
              </>
            )}
          </View>

          <Pressable
            onPress={() => void handlePickFile()}
            style={styles.fallbackLink}
            accessibilityRole="button"
          >
            <View style={styles.fallbackLinkIcon}>
              <Ionicons name="cloud-upload-outline" size={20} color={colors.primary} />
            </View>
            <View style={styles.flex}>
              <Text style={styles.fallbackLinkTitle}>Use a file instead</Text>
              <Text style={styles.rowMeta}>ZIP, CSV, or GeoJSON · works offline</Text>
            </View>
            <Ionicons name="chevron-forward" size={18} color={colors.textSecondary} />
          </Pressable>

          {lastBatch ? (
            <View style={styles.lastCard}>
              <View style={styles.lastIcon}>
                <Ionicons name="time-outline" size={18} color={colors.textSecondary} />
              </View>
              <View style={styles.flex}>
                <Text style={styles.rowTitle}>Last import</Text>
                <Text style={styles.rowMeta} numberOfLines={1}>
                  {lastBatch.counts.imported} added · {lastBatch.counts.merged} merged ·{' '}
                  {lastBatch.counts.unresolved} no location · {lastBatch.counts.skipped} skipped
                </Text>
              </View>
              <Pressable
                onPress={() => handleUndo(lastBatch.importBatchId)}
                style={styles.undoLink}
                accessibilityRole="button"
              >
                <Text style={styles.undoText}>Undo</Text>
              </Pressable>
            </View>
          ) : null}

          <View style={styles.footerRow}>
            <Ionicons name="lock-closed-outline" size={13} color={colors.textSecondary} />
            <Text style={styles.footerText}>
              Imports run on-device. Google tokens are never saved.
            </Text>
          </View>
        </>
      )}

      {busy && (
        <>
          <View style={styles.progressCard}>
            <View style={styles.progressIcon}>
              <ActivityIndicator size="large" color={colors.primary} />
            </View>
            <Text style={styles.title}>{resolveLabel}</Text>
            <Text style={styles.body}>{resolveSub}</Text>
            {phase === 'resolving' && progress.total > 0 ? (
              <View style={styles.progressTrack}>
                <View
                  style={[
                    styles.progressFill,
                    {
                      width: `${Math.round((progress.done / progress.total) * 100)}%`,
                      backgroundColor: colors.primary,
                    },
                  ]}
                />
              </View>
            ) : null}
            {phase === 'authorizing' ? (
              <Text style={styles.hint}>
                {authMode === 'portability'
                  ? 'Approve sharing your Google Maps data. Polaris never sees your password or keeps your tokens.'
                  : 'Sign in and choose your Takeout archive. Nothing is uploaded to Polaris.'}
              </Text>
            ) : null}
            {phase === 'portability' ? (
              <Text style={styles.hint}>
                Keep Polaris open. If you cancel, Polaris resets the Google authorization
                automatically.
              </Text>
            ) : null}
          </View>
          {notice ? <Text style={styles.notice}>{notice}</Text> : null}
          <Button title="Cancel" onPress={handleCancelWork} variant="outline" />
        </>
      )}

      {phase === 'preview' && (
        <>
          <Text style={styles.title}>Review import</Text>
          <Text style={styles.body}>
            {candidates.length} parsed ·{' '}
            {source === 'google_drive'
              ? 'Google Drive'
              : source === 'google_portability'
                ? 'Google'
                : 'File'}
          </Text>
          {error ? <Text style={styles.error}>{error}</Text> : null}

          <View style={styles.statsRow}>
            <View style={styles.statCard}>
              <Text style={[styles.statValue, { color: colors.success ?? '#34C759' }]}>
                {plan.counts.imported}
              </Text>
              <Text style={styles.statLabel}>New</Text>
            </View>
            <View style={styles.statCard}>
              <Text style={[styles.statValue, { color: colors.primary }]}>
                {plan.counts.merged}
              </Text>
              <Text style={styles.statLabel}>Merged</Text>
            </View>
            <View style={styles.statCard}>
              <Text style={styles.statValue}>{plan.counts.skipped}</Text>
              <Text style={styles.statLabel}>Skipped</Text>
            </View>
            <View style={styles.statCard}>
              <Text style={[styles.statValue, { color: colors.warning ?? '#FF9500' }]}>
                {plan.counts.unresolved}
              </Text>
              <Text style={styles.statLabel}>No location</Text>
            </View>
          </View>

          {candidates.length > 0 ? (
            <>
              <Text style={styles.sectionTitle}>Sample</Text>
              <View style={styles.card}>
                {candidates.slice(0, 4).map((candidate) => (
                  <View key={candidate.id} style={styles.sampleRow}>
                    <View style={styles.sampleIcon}>
                      <Ionicons
                        name={candidate.rating ? 'star' : 'location-outline'}
                        size={15}
                        color={colors.primary}
                      />
                    </View>
                    <View style={styles.flex}>
                      <Text style={styles.rowTitle} numberOfLines={1}>
                        {candidate.name}
                      </Text>
                      <Text style={styles.rowMeta} numberOfLines={1}>
                        {candidate.sourceListName ??
                          candidate.address ??
                          candidate.googleMapsUrl ??
                          'No address'}
                        {candidate.rating ? ` · ${candidate.rating}★` : ''}
                      </Text>
                    </View>
                  </View>
                ))}
                {candidates.length > 4 ? (
                  <Text style={styles.hint}>+ {candidates.length - 4} more</Text>
                ) : null}
              </View>
            </>
          ) : null}

          <Text style={styles.sectionTitle}>If a place already exists</Text>
          <View style={styles.card}>
            {STRATEGIES.map((option) => {
              const selected = strategy === option.value;
              return (
                <Pressable
                  key={option.value}
                  onPress={() => setStrategy(option.value)}
                  accessibilityRole="radio"
                  accessibilityState={{ selected }}
                  style={[styles.optionRow, selected && styles.optionRowSelected]}
                >
                  <Ionicons
                    name={selected ? 'radio-button-on' : 'radio-button-off'}
                    size={20}
                    color={selected ? colors.primary : colors.textSecondary}
                  />
                  <View style={styles.flex}>
                    <Text style={styles.rowTitle}>{option.label}</Text>
                    <Text style={styles.rowMeta}>{option.hint}</Text>
                  </View>
                </Pressable>
              );
            })}
          </View>

          {sourceListNames.length > 0 ? (
            <>
              <Text style={styles.sectionTitle}>Google Maps lists</Text>
              <View style={styles.card}>
                <Pressable
                  onPress={() => setPreserveSourceLists((value) => !value)}
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: preserveSourceLists }}
                  style={styles.optionRow}
                >
                  <Ionicons
                    name={preserveSourceLists ? 'checkbox' : 'square-outline'}
                    size={20}
                    color={preserveSourceLists ? colors.primary : colors.textSecondary}
                  />
                  <View style={styles.flex}>
                    <Text style={styles.rowTitle}>Keep lists separate</Text>
                    <Text style={styles.rowMeta} numberOfLines={2}>
                      {sourceListNames.join(' · ')}
                    </Text>
                  </View>
                </Pressable>
              </View>
            </>
          ) : null}

          <Text style={styles.sectionTitle}>
            {preserveActive ? 'Fallback list' : 'Save to list'}
          </Text>
          <View style={styles.card}>
            <View style={styles.chips}>
              {lists.map((list) => {
                const selected = targetListId === list.id;
                return (
                  <Pressable
                    key={list.id}
                    onPress={() => setTargetListId(list.id)}
                    style={[styles.chip, selected && styles.chipSelected]}
                  >
                    <Text style={[styles.chipText, selected && styles.chipTextSelected]}>
                      {list.emoji ?? '📍'} {list.name}
                    </Text>
                  </Pressable>
                );
              })}
              <Pressable
                onPress={() => setTargetListId(undefined)}
                style={[styles.chip, targetListId === undefined && styles.chipSelected]}
              >
                <Text
                  style={[styles.chipText, targetListId === undefined && styles.chipTextSelected]}
                >
                  + New list
                </Text>
              </Pressable>
            </View>
            {targetListId === undefined ? (
              <TextInput
                style={styles.input}
                value={newListName}
                onChangeText={setNewListName}
                placeholder="New list name"
                placeholderTextColor={colors.textSecondary}
              />
            ) : null}
          </View>

          {plan.unresolved.length > 0 ? (
            <>
              <Text style={styles.sectionTitle}>Needs a location ({plan.unresolved.length})</Text>
              <Text style={styles.hint}>
                Enter coordinates or skip. Unresolved places won't be imported.
              </Text>
              {plan.unresolved.map((candidate) => (
                <View key={candidate.id} style={styles.unresolvedCard}>
                  <View style={styles.unresolvedHeader}>
                    <View style={styles.unresolvedIcon}>
                      <Ionicons
                        name="alert-circle-outline"
                        size={18}
                        color={colors.warning ?? '#FF9500'}
                      />
                    </View>
                    <View style={styles.flex}>
                      <Text style={styles.rowTitle} numberOfLines={1}>
                        {candidate.name}
                      </Text>
                      <Text style={styles.rowMeta} numberOfLines={1}>
                        {candidate.address ?? candidate.googleMapsUrl ?? 'No address'}
                      </Text>
                    </View>
                  </View>
                  <TextInput
                    style={styles.input}
                    value={pinInputs[candidate.id] ?? ''}
                    onChangeText={(text) =>
                      setPinInputs((current) => ({ ...current, [candidate.id]: text }))
                    }
                    placeholder="lat, lng"
                    placeholderTextColor={colors.textSecondary}
                    keyboardType="numbers-and-punctuation"
                  />
                  <View style={styles.buttonRow}>
                    <Button
                      title="Use location"
                      onPress={() => handleApplyPin(candidate.id)}
                      size="sm"
                    />
                    <Button
                      title="Skip"
                      onPress={() => handleSkipCandidate(candidate.id)}
                      variant="ghost"
                      size="sm"
                    />
                  </View>
                </View>
              ))}
            </>
          ) : null}

          <View style={styles.actionRow}>
            <Button title="Back" onPress={handleStartOver} variant="ghost" />
            <View style={styles.flex}>
              <Button
                title={`Import ${importableCount} place${importableCount === 1 ? '' : 's'}`}
                onPress={handleApply}
                disabled={importableCount === 0}
              />
            </View>
          </View>
          {preserveActive ? (
            <Text style={styles.hint}>
              Named Google lists are preserved; other places use the fallback list.
            </Text>
          ) : null}
        </>
      )}

      {phase === 'summary' && batch && (
        <>
          <View style={styles.successCard}>
            <View style={styles.successIcon}>
              <Ionicons name="checkmark" size={32} color="#FFFFFF" />
            </View>
            <Text style={styles.title}>Import complete</Text>
            <Text style={styles.body}>
              {batch.counts.imported} added · {batch.counts.merged} merged ·{' '}
              {batch.counts.unresolved} unresolved · {batch.counts.skipped} skipped
            </Text>
            {batch.createdListNames && batch.createdListNames.length > 0 ? (
              <Text style={styles.hint} numberOfLines={2}>
                {batch.createdListNames.length === 1 ? 'List created' : 'Lists created'}:{' '}
                {batch.createdListNames.join(', ')}
              </Text>
            ) : null}
          </View>
          <View style={styles.card}>
            <Button
              title="Undo this import"
              onPress={() => handleUndo(batch.importBatchId)}
              variant="outline"
            />
            <Button title="Done" onPress={handleFinish} variant="ghost" />
          </View>
        </>
      )}
    </ScrollView>
  );
}

function createStyles(colors: {
  background: string;
  text: string;
  textSecondary: string;
  border: string;
  primary: string;
  surface?: string;
  card?: string;
  error?: string;
  warning?: string;
  success?: string;
}) {
  const cardBg =
    colors.surface ?? colors.card ?? (colors.background === '#000000' ? '#1C1C1E' : '#FFFFFF');
  const primaryTint = `${colors.primary}14`;
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: colors.background },
    content: { padding: spacing.md, paddingBottom: spacing.xxl, gap: spacing.md },
    flex: { flex: 1 },
    hero: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, paddingTop: spacing.xs },
    heroIcon: {
      width: 52,
      height: 52,
      borderRadius: 16,
      backgroundColor: colors.primary,
      alignItems: 'center',
      justifyContent: 'center',
    },
    title: { ...typography.h2, color: colors.text },
    body: { ...typography.body, color: colors.textSecondary },
    hint: { ...typography.caption, color: colors.textSecondary },
    notice: { ...typography.body, color: colors.primary },
    error: { ...typography.body, color: colors.error ?? '#FF453A' },
    sectionTitle: { ...typography.h3, color: colors.text, marginTop: spacing.xs },
    card: {
      backgroundColor: cardBg,
      borderRadius: borderRadius.lg,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      padding: spacing.md,
      gap: spacing.sm,
    },
    primaryCard: {
      backgroundColor: cardBg,
      borderRadius: borderRadius.xl ?? 20,
      borderWidth: 1.5,
      borderColor: colors.primary,
      padding: spacing.md,
      gap: spacing.md,
    },
    connectTitleRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
    connectIcon: {
      width: 38,
      height: 38,
      borderRadius: 12,
      backgroundColor: colors.primary,
      alignItems: 'center',
      justifyContent: 'center',
    },
    scopeRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
    scopeChip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
      backgroundColor: primaryTint,
      paddingHorizontal: spacing.sm,
      paddingVertical: 5,
      borderRadius: 999,
    },
    scopeChipText: { ...typography.caption, color: colors.primary, fontWeight: '600' },
    sectionLabel: {
      ...typography.caption,
      color: colors.textSecondary,
      fontWeight: '700',
      letterSpacing: 0.5,
      textTransform: 'uppercase',
      marginTop: spacing.xs,
    },
    cardHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
    cardTitle: { ...typography.h3, color: colors.text },
    recommendedPill: {
      backgroundColor: primaryTint,
      paddingHorizontal: spacing.sm,
      paddingVertical: 3,
      borderRadius: 999,
    },
    recommendedText: {
      fontSize: 10,
      fontWeight: '700',
      letterSpacing: 0.6,
      color: colors.primary,
    },
    featureList: { gap: spacing.sm },
    featureRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
    featureIcon: {
      width: 34,
      height: 34,
      borderRadius: 10,
      alignItems: 'center',
      justifyContent: 'center',
    },
    featureText: { ...typography.body, color: colors.text, fontWeight: '600' },
    featureSub: { ...typography.caption, color: colors.textSecondary },
    privacyRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      paddingHorizontal: 2,
    },
    privacyText: { ...typography.caption, color: colors.textSecondary, flex: 1 },
    driveTitleRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
    steps: { gap: spacing.sm },
    stepRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
    stepBadge: {
      width: 26,
      height: 26,
      borderRadius: 13,
      backgroundColor: primaryTint,
      alignItems: 'center',
      justifyContent: 'center',
    },
    stepNumber: { ...typography.caption, color: colors.primary, fontWeight: '700' },
    stepTitle: { ...typography.body, color: colors.text, fontWeight: '600' },
    stepSub: { ...typography.caption, color: colors.textSecondary },
    setupBox: {
      backgroundColor: `${colors.warning ?? '#FF9500'}14`,
      borderRadius: borderRadius.md,
      padding: spacing.sm,
      gap: spacing.xs,
    },
    setupRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
    setupText: { ...typography.body, color: colors.text, fontWeight: '600', flex: 1 },
    setupLink: { flexDirection: 'row', alignItems: 'center', gap: 2, marginLeft: 26 },
    setupLinkText: { ...typography.caption, color: colors.primary, fontWeight: '600' },
    regionNote: { ...typography.caption, color: colors.textSecondary },
    helpCard: {
      backgroundColor: `${colors.warning ?? '#FF9500'}14`,
      borderRadius: borderRadius.lg,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: `${colors.warning ?? '#FF9500'}66`,
      padding: spacing.md,
      gap: spacing.sm,
    },
    fallbackCard: {
      backgroundColor: cardBg,
      borderRadius: borderRadius.lg,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      padding: spacing.md,
      gap: spacing.sm,
    },
    fallbackHeader: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
    fallbackIcon: {
      width: 42,
      height: 42,
      borderRadius: 12,
      backgroundColor: primaryTint,
      alignItems: 'center',
      justifyContent: 'center',
    },
    fallbackTitleRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
    offlinePill: {
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      borderRadius: 999,
      paddingHorizontal: 6,
      paddingVertical: 1,
    },
    offlineText: {
      fontSize: 9,
      fontWeight: '700',
      letterSpacing: 0.4,
      color: colors.textSecondary,
    },
    lastCard: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      backgroundColor: cardBg,
      borderRadius: borderRadius.lg,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
    },
    lastIcon: {
      width: 32,
      height: 32,
      borderRadius: 10,
      backgroundColor: `${colors.textSecondary}1A`,
      alignItems: 'center',
      justifyContent: 'center',
    },
    undoLink: { paddingHorizontal: spacing.sm, paddingVertical: 4 },
    undoText: { ...typography.body, color: colors.primary, fontWeight: '600' },
    footerRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing.xs,
      paddingTop: spacing.xs,
    },
    footerText: { ...typography.caption, color: colors.textSecondary },
    progressCard: {
      alignItems: 'center',
      gap: spacing.sm,
      backgroundColor: cardBg,
      borderRadius: borderRadius.xl ?? 20,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      padding: spacing.lg,
      marginTop: spacing.lg,
    },
    progressIcon: {
      width: 64,
      height: 64,
      borderRadius: 32,
      backgroundColor: primaryTint,
      alignItems: 'center',
      justifyContent: 'center',
    },
    progressTrack: {
      width: '100%',
      height: 6,
      borderRadius: 3,
      backgroundColor: `${colors.textSecondary}26`,
      overflow: 'hidden',
    },
    progressFill: { height: 6, borderRadius: 3 },
    statsRow: { flexDirection: 'row', gap: spacing.xs },
    statCard: {
      flex: 1,
      backgroundColor: cardBg,
      borderRadius: borderRadius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      alignItems: 'center',
      paddingVertical: spacing.sm,
      paddingHorizontal: 2,
    },
    statValue: { ...typography.h3, color: colors.text },
    statLabel: { fontSize: 10, fontWeight: '600', color: colors.textSecondary, marginTop: 2 },
    rowTitle: { ...typography.body, color: colors.text, fontWeight: '600' },
    rowMeta: { ...typography.caption, color: colors.textSecondary },
    sampleRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingVertical: spacing.xs,
    },
    sampleIcon: {
      width: 28,
      height: 28,
      borderRadius: 8,
      backgroundColor: primaryTint,
      alignItems: 'center',
      justifyContent: 'center',
    },
    optionRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingVertical: spacing.xs,
    },
    optionRowSelected: { opacity: 1 },
    chips: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
    chip: {
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xs,
      borderRadius: borderRadius.full ?? 999,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: cardBg,
    },
    chipSelected: { borderColor: colors.primary, backgroundColor: primaryTint },
    chipText: { ...typography.caption, color: colors.text },
    chipTextSelected: { color: colors.primary, fontWeight: '600' },
    input: {
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: borderRadius.md,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xs,
      color: colors.text,
      backgroundColor: colors.background,
    },
    buttonRow: { flexDirection: 'row', gap: spacing.sm, flexWrap: 'wrap', alignItems: 'center' },
    unresolvedCard: {
      backgroundColor: cardBg,
      borderRadius: borderRadius.lg,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      padding: spacing.md,
      gap: spacing.sm,
    },
    unresolvedHeader: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
    unresolvedIcon: {
      width: 30,
      height: 30,
      borderRadius: 9,
      backgroundColor: `${colors.warning ?? '#FF9500'}1A`,
      alignItems: 'center',
      justifyContent: 'center',
    },
    actionRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
    successCard: {
      alignItems: 'center',
      gap: spacing.sm,
      backgroundColor: cardBg,
      borderRadius: borderRadius.xl ?? 20,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      padding: spacing.lg,
      marginTop: spacing.lg,
    },
    successIcon: {
      width: 64,
      height: 64,
      borderRadius: 32,
      backgroundColor: colors.success ?? '#34C759',
      alignItems: 'center',
      justifyContent: 'center',
    },
    resetRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
    resetText: { ...typography.caption, color: colors.success ?? '#34C759', fontWeight: '600' },
    wizardCard: {
      backgroundColor: cardBg,
      borderRadius: borderRadius.xl ?? 20,
      borderWidth: 1.5,
      borderColor: colors.primary,
      padding: spacing.md,
      gap: spacing.md,
    },
    wizardHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing.sm,
    },
    stepPill: {
      backgroundColor: primaryTint,
      paddingHorizontal: spacing.sm,
      paddingVertical: 3,
      borderRadius: 999,
    },
    stepPillText: {
      fontSize: 10,
      fontWeight: '700',
      letterSpacing: 0.6,
      color: colors.primary,
    },
    whyButtonText: { ...typography.caption, color: colors.primary, fontWeight: '600' },
    segmentRow: { flexDirection: 'row', gap: 4 },
    segment: {
      flex: 1,
      height: 4,
      borderRadius: 2,
      backgroundColor: `${colors.textSecondary}33`,
    },
    segmentActive: { backgroundColor: colors.primary },
    whyText: {
      ...typography.caption,
      color: colors.textSecondary,
      backgroundColor: `${colors.textSecondary}14`,
      borderRadius: borderRadius.md,
      padding: spacing.sm,
    },
    returnBanner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      backgroundColor: primaryTint,
      borderRadius: borderRadius.md,
      padding: spacing.sm,
    },
    returnBannerIcon: {
      width: 28,
      height: 28,
      borderRadius: 8,
      alignItems: 'center',
      justifyContent: 'center',
    },
    returnBannerTitle: { ...typography.caption, color: colors.text, fontWeight: '700' },
    returnBannerText: { ...typography.caption, color: colors.textSecondary },
    wizardTitleRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
    wizardStepIcon: {
      width: 38,
      height: 38,
      borderRadius: 12,
      backgroundColor: primaryTint,
      alignItems: 'center',
      justifyContent: 'center',
    },
    wizardTitle: { ...typography.h3, color: colors.text, flex: 1 },
    checklist: { gap: spacing.xs },
    checkRow: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.sm },
    checkIcon: {
      width: 20,
      height: 20,
      borderRadius: 10,
      backgroundColor: colors.primary,
      alignItems: 'center',
      justifyContent: 'center',
      marginTop: 1,
    },
    checkText: { ...typography.body, color: colors.text, flex: 1 },
    waitBox: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      backgroundColor: `${colors.textSecondary}12`,
      borderRadius: borderRadius.md,
      padding: spacing.sm,
    },
    waitIcon: {
      width: 36,
      height: 36,
      borderRadius: 10,
      backgroundColor: primaryTint,
      alignItems: 'center',
      justifyContent: 'center',
    },
    linkRow: { flexDirection: 'row', gap: spacing.sm },
    tipCard: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      backgroundColor: primaryTint,
      borderRadius: borderRadius.md,
      padding: spacing.sm,
    },
    tipIcon: {
      width: 32,
      height: 32,
      borderRadius: 9,
      backgroundColor: cardBg,
      alignItems: 'center',
      justifyContent: 'center',
    },
    wizardBack: {
      flexDirection: 'row',
      alignItems: 'center',
      alignSelf: 'flex-start',
      gap: 4,
      paddingVertical: 2,
    },
    wizardBackText: { ...typography.caption, color: colors.textSecondary, fontWeight: '600' },
    fallbackLink: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      backgroundColor: cardBg,
      borderRadius: borderRadius.lg,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
    },
    fallbackLinkIcon: {
      width: 36,
      height: 36,
      borderRadius: 10,
      backgroundColor: primaryTint,
      alignItems: 'center',
      justifyContent: 'center',
    },
    fallbackLinkTitle: { ...typography.body, color: colors.text, fontWeight: '600' },
  });
}

export default GoogleMapsImportFlow;
