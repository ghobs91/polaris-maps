import React, { useCallback, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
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
import { parseImportFile, parseTakeoutZipParts } from '../../services/googleImport/fileImport';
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
  createGooglePortabilityClient,
  fetchGooglePortabilityArchives,
  getGoogleImportConfigurationStatus,
  pollGooglePortabilityJob,
} from '../../services/googleImport/portabilityClient';
import type { GooglePortabilityJobState } from '../../services/googleImport/portabilityClient';
import {
  authorizeGoogleImport,
  GoogleAuthCancelledError,
} from '../../services/googleImport/googleOAuth';

type Phase = 'source' | 'authorizing' | 'polling' | 'reading' | 'resolving' | 'preview' | 'summary';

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
 * Primary path: Google Data Portability (reviews plus, when restricted scopes
 * are enabled in the build, Starred places and Home/Work labels).
 * Fallback: on-device Takeout ZIP / Saved CSV / GeoJSON import.
 */
export function GoogleMapsImportFlow() {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const lists = usePlaceListStore((s) => s.lists);

  const [phase, setPhase] = useState<Phase>('source');
  const [source, setSource] = useState<GoogleImportSource>('takeout_zip');
  const [candidates, setCandidates] = useState<ImportCandidate[]>([]);
  const [strategy, setStrategy] = useState<ImportMergeStrategy>('skipDuplicates');
  const [targetListId, setTargetListId] = useState<string | undefined>(undefined);
  const [newListName, setNewListName] = useState('Google Maps Import');
  const [preserveSourceLists, setPreserveSourceLists] = useState(true);
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [jobState, setJobState] = useState<GooglePortabilityJobState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [batch, setBatch] = useState<ImportBatchRecord | null>(null);
  const [authorizationReset, setAuthorizationReset] = useState(false);
  const [fallbackHelp, setFallbackHelp] = useState(false);
  const [pinInputs, setPinInputs] = useState<Record<string, string>>({});
  const abortRef = useRef<AbortController | null>(null);

  const lastBatch = useMemo(() => getLastImportBatch(), [phase, batch]);
  const config = useMemo(() => getGoogleImportConfigurationStatus(), [phase, batch]);
  const requestedScopes = config.allowedScopes;
  const includesSavedLists = config.categories.savedLists;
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
    setCandidates([]);
    setError(null);
    setNotice(null);
    setJobState(null);
    setProgress({ done: 0, total: 0 });
    setPinInputs({});
    setAuthorizationReset(false);
    setFallbackHelp(false);
    setPreserveSourceLists(true);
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

  const openGoogleTakeout = useCallback(() => {
    void Linking.openURL('https://takeout.google.com/');
  }, []);

  const showSetupHelp = useCallback(() => {
    const lines = [
      'App (.env before build):',
      'EXPO_PUBLIC_ENABLE_GOOGLE_PORTABILITY_IMPORT=1',
      'EXPO_PUBLIC_GOOGLE_OAUTH_CLIENT_ID=<iOS client id>',
      'EXPO_PUBLIC_GOOGLE_PORTABILITY_API_URL=<worker URL>',
      'EXPO_PUBLIC_GOOGLE_IMPORT_ENABLE_RESTRICTED_SCOPES=1 (saved lists)',
      '',
      'Worker:',
      'GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET,',
      'GOOGLE_OAUTH_REDIRECT_URI, GOOGLE_IMPORT_ENABLE_RESTRICTED_SCOPES=1',
      '',
      'Or import a Takeout ZIP / CSV / GeoJSON file now — no setup needed.',
    ];
    Alert.alert('Set up Google import', lines.join('\n'));
  }, []);

  const handleConnectGoogle = useCallback(async () => {
    const current = getGoogleImportConfigurationStatus();
    if (!current.ready) {
      setError(current.reason ?? 'Google sign-in is not configured in this build.');
      return;
    }
    resetFlowState();
    const controller = new AbortController();
    abortRef.current = controller;
    setPhase('authorizing');
    let jobId: string | null = null;
    let resetOk = false;
    let parsedSource: GoogleImportSource | null = null;
    let parsedCandidates: ImportCandidate[] = [];
    try {
      const { code, redirectUri, codeVerifier } = await authorizeGoogleImport(requestedScopes);
      const client = createGooglePortabilityClient();
      const started = await client.initiate({
        code,
        redirectUri,
        codeVerifier,
        scopes: requestedScopes,
        signal: controller.signal,
      });
      jobId = started.jobId;
      setJobState(started.state);
      setPhase('polling');
      try {
        const terminal = await pollGooglePortabilityJob(client, started.jobId, {
          signal: controller.signal,
          onUpdate: (status) => setJobState(status.state),
        });
        setJobState(terminal.state);
        if (terminal.state === 'COMPLETE') {
          setPhase('reading');
          const archives = await fetchGooglePortabilityArchives(client, terminal, {
            signal: controller.signal,
          });
          const parsed = parseTakeoutZipParts(archives, 'google_portability');
          parsedSource = parsed.source;
          parsedCandidates = parsed.candidates;
        } else if (terminal.state === 'CANCELLED') {
          setNotice('Google export was cancelled. Try a Takeout file instead.');
          setFallbackHelp(true);
        } else {
          setError(
            terminal.message ||
              'Google could not prepare your export. Try importing a Takeout file instead.',
          );
          setFallbackHelp(true);
        }
      } finally {
        // Revoke the Data Portability grant after success, failure or cancel.
        if (jobId) {
          try {
            await client.resetAuthorization({ jobId });
            resetOk = true;
          } catch {
            resetOk = false;
          }
        }
        abortRef.current = null;
      }
      if (resetOk) setAuthorizationReset(true);
      if (parsedSource) {
        await resolveAndPreview(parsedSource, parsedCandidates);
      } else if (!controller.signal.aborted) {
        setPhase('source');
      }
    } catch (e) {
      abortRef.current = null;
      if (e instanceof GoogleAuthCancelledError) {
        setNotice('Google sign-in closed. Nothing was imported.');
        setFallbackHelp(true);
        Alert.alert(
          'Did Google block sign-in?',
          'Google Data Portability is only available in some countries. You can import your Saved lists and Reviews with a Google Takeout file instead — no Google sign-in needed.',
          [
            { text: 'Not now', style: 'cancel' },
            { text: 'Open Takeout', onPress: openGoogleTakeout },
            { text: 'Choose file', onPress: () => void handlePickFile() },
          ],
        );
      } else {
        setError(
          `${(e as Error).message || 'Google import failed.'} You can import a Takeout file instead.`,
        );
        setFallbackHelp(true);
      }
      setPhase('source');
    }
  }, [requestedScopes, resetFlowState, resolveAndPreview, openGoogleTakeout, handlePickFile]);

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
    const record = applyImportPlan(plan, { authorizationReset });
    setBatch(record);
    setPhase('summary');
    setNotice(null);
  }, [plan, authorizationReset]);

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

  const busy =
    phase === 'authorizing' || phase === 'polling' || phase === 'reading' || phase === 'resolving';
  const importableCount = plan.counts.imported + plan.counts.merged;

  const resolveLabel =
    phase === 'authorizing'
      ? 'Connecting to Google'
      : phase === 'polling'
        ? 'Preparing your Google export'
        : phase === 'reading'
          ? 'Reading your export'
          : 'Finding place locations';
  const resolveSub =
    phase === 'polling'
      ? `Google is building the archive${jobState ? ` · ${jobState}` : ''}`
      : phase === 'reading'
        ? 'Downloading and parsing on-device'
        : phase === 'resolving'
          ? `${progress.done} of ${progress.total} places checked`
          : 'Finish signing in to continue';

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
              <Text style={styles.title}>Move from Google Maps</Text>
              <Text style={styles.body}>Saved lists, places and reviews in a few taps.</Text>
            </View>
          </View>

          {notice ? <Text style={styles.notice}>{notice}</Text> : null}
          {error ? <Text style={styles.error}>{error}</Text> : null}

          {fallbackHelp ? (
            <View style={styles.helpCard}>
              <View style={styles.fallbackHeader}>
                <View style={styles.fallbackIcon}>
                  <Ionicons name="cloud-upload-outline" size={22} color={colors.primary} />
                </View>
                <View style={styles.flex}>
                  <Text style={styles.cardTitle}>Import from Takeout instead</Text>
                  <Text style={styles.body}>
                    Google Data Portability isn't available in every country. A Takeout export works
                    anywhere and stays on this device.
                  </Text>
                </View>
              </View>
              <Button title="Choose Takeout file" onPress={handlePickFile} size="sm" />
              <Button
                title="Open Google Takeout"
                onPress={openGoogleTakeout}
                variant="outline"
                size="sm"
              />
            </View>
          ) : null}

          <View style={styles.primaryCard}>
            <View style={styles.cardHeader}>
              <Text style={styles.cardTitle}>Google account</Text>
              <View style={styles.recommendedPill}>
                <Text style={styles.recommendedText}>RECOMMENDED</Text>
              </View>
            </View>

            <View style={styles.featureList}>
              <View style={styles.featureRow}>
                <View style={[styles.featureIcon, { backgroundColor: `${colors.primary}1F` }]}>
                  <Ionicons name="star-half-outline" size={18} color={colors.primary} />
                </View>
                <Text style={styles.featureText}>Reviews & ratings</Text>
              </View>
              <View style={styles.featureRow}>
                <View
                  style={[
                    styles.featureIcon,
                    {
                      backgroundColor: includesSavedLists
                        ? `${colors.success ?? '#34C759'}1F`
                        : `${(colors as { textSecondary?: string }).textSecondary ?? '#8E8E93'}1F`,
                    },
                  ]}
                >
                  <Ionicons
                    name={includesSavedLists ? 'bookmarks-outline' : 'lock-closed-outline'}
                    size={18}
                    color={
                      includesSavedLists
                        ? (colors.success ?? '#34C759')
                        : (colors as { textSecondary?: string }).textSecondary
                    }
                  />
                </View>
                <View style={styles.flex}>
                  <Text style={styles.featureText}>Saved lists</Text>
                  <Text style={styles.featureSub} numberOfLines={1}>
                    {includesSavedLists
                      ? 'Starred places · Home & Work'
                      : 'Enable restricted scopes in this build'}
                  </Text>
                </View>
              </View>
            </View>

            {config.ready ? (
              <>
                <Button
                  title={includesSavedLists ? 'Connect Google' : 'Connect Google (Reviews)'}
                  onPress={handleConnectGoogle}
                />
                <View style={styles.privacyRow}>
                  <Ionicons name="shield-checkmark-outline" size={14} color={colors.primary} />
                  <Text style={styles.privacyText} numberOfLines={2}>
                    Uses Google's Data Portability API. The grant is revoked after import.
                  </Text>
                </View>
                <Text style={styles.regionNote}>
                  Available only in some countries. If Google says it isn't available, use the
                  Takeout file option below.
                </Text>
              </>
            ) : (
              <View style={styles.setupBox}>
                <View style={styles.setupRow}>
                  <Ionicons name="warning-outline" size={18} color={colors.warning ?? '#FF9500'} />
                  <Text style={styles.setupText}>Google sign-in isn't set up in this build</Text>
                </View>
                <Pressable onPress={showSetupHelp} style={styles.setupLink}>
                  <Text style={styles.setupLinkText}>Show setup steps</Text>
                  <Ionicons name="chevron-forward" size={14} color={colors.primary} />
                </Pressable>
              </View>
            )}
          </View>

          <View style={styles.fallbackCard}>
            <View style={styles.fallbackHeader}>
              <View style={styles.fallbackIcon}>
                <Ionicons name="cloud-upload-outline" size={22} color={colors.primary} />
              </View>
              <View style={styles.flex}>
                <View style={styles.fallbackTitleRow}>
                  <Text style={styles.cardTitle}>Have a Takeout file?</Text>
                  <View style={styles.offlinePill}>
                    <Text style={styles.offlineText}>OFFLINE</Text>
                  </View>
                </View>
                <Text style={styles.body}>ZIP, CSV or GeoJSON · no Google sign-in needed</Text>
              </View>
            </View>
            <Button title="Choose file" onPress={handlePickFile} variant="outline" size="sm" />
          </View>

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
            {phase === 'polling' ? (
              <Text style={styles.hint}>
                Keep this screen open. You'll still be able to switch to file import if it fails.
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
            {candidates.length} parsed · {source === 'google_portability' ? 'Google' : 'File'}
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
            {batch.authorizationReset ? (
              <View style={styles.resetRow}>
                <Ionicons name="shield-checkmark" size={14} color={colors.success ?? '#34C759'} />
                <Text style={styles.resetText}>Google grant revoked</Text>
              </View>
            ) : null}
          </View>
          <View style={styles.card}>
            <Button
              title="Undo this import"
              onPress={() => handleUndo(batch.importBatchId)}
              variant="outline"
            />
            <Button title="Done" onPress={handleStartOver} variant="ghost" />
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
  });
}

export default GoogleMapsImportFlow;
