import React, { useCallback, useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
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
import { parseImportFile } from '../../services/googleImport/fileImport';
import { parseTakeoutZip } from '../../services/googleImport/fileImport';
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
  getPortabilityUnavailableReason,
  createGooglePortabilityClient,
  pollGooglePortabilityJob,
} from '../../services/googleImport/portabilityClient';
import type { GooglePortabilityJobState } from '../../services/googleImport/portabilityClient';
import {
  authorizeGoogleReviews,
  GoogleAuthCancelledError,
} from '../../services/googleImport/googleOAuth';

type Phase = 'source' | 'authorizing' | 'polling' | 'reading' | 'resolving' | 'preview' | 'summary';

const STRATEGIES: { value: ImportMergeStrategy; label: string; hint: string }[] = [
  {
    value: 'skipDuplicates',
    label: 'Skip duplicates',
    hint: 'Keep your existing saved places and ignore matches.',
  },
  {
    value: 'mergeNotesAndReviews',
    label: 'Merge notes & reviews',
    hint: 'Combine notes and reviews into the existing saved place.',
  },
  {
    value: 'overwrite',
    label: 'Overwrite',
    hint: 'Replace existing saved place fields with imported data.',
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
 * Two source paths share one normalization/preview/apply pipeline:
 *  - OAuth Data Portability (reviews only; requires a configured worker and
 *    regional eligibility, behind ENABLE_GOOGLE_PORTABILITY_IMPORT);
 *  - local Takeout ZIP / Saved CSV / GeoJSON, always available offline.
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
  const [pinInputs, setPinInputs] = useState<Record<string, string>>({});
  const [showFileHint, setShowFileHint] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const lastBatch = useMemo(() => getLastImportBatch(), [phase, batch]);
  const portabilityUnavailable = useMemo(() => getPortabilityUnavailableReason(), []);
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
    setShowFileHint(false);
    setPreserveSourceLists(true);
  }, []);

  const resolveAndPreview = useCallback(
    async (nextSource: GoogleImportSource, parsedCandidates: ImportCandidate[]) => {
      if (parsedCandidates.length === 0) {
        setError(
          'That file had no saved places or reviews we could read. Try another Takeout file.',
        );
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
          setNotice('Import cancelled before anything was saved.');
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

  const handleConnectGoogle = useCallback(async () => {
    if (portabilityUnavailable) {
      setError(portabilityUnavailable);
      return;
    }
    resetFlowState();
    const controller = new AbortController();
    abortRef.current = controller;
    setPhase('authorizing');
    let jobId: string | null = null;
    let parsedSource: GoogleImportSource | null = null;
    let parsedCandidates: ImportCandidate[] = [];
    try {
      const { code, redirectUri } = await authorizeGoogleReviews();
      const client = createGooglePortabilityClient();
      const started = await client.initiate({ code, redirectUri, signal: controller.signal });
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
          const bytes = await client.fetchArchive(terminal, { signal: controller.signal });
          const parsed = parseTakeoutZip(bytes);
          parsedSource = parsed.source;
          parsedCandidates = parsed.candidates;
        } else if (terminal.state === 'CANCELLED') {
          setNotice('Google export was cancelled. You can import a Takeout file instead.');
        } else {
          setError(
            terminal.message ||
              'Google could not prepare your reviews export. Try importing a Takeout file instead.',
          );
        }
      } finally {
        // Revoke the Data Portability grant after success, failure or cancel.
        if (jobId) {
          await client.resetAuthorization({ jobId }).catch(() => undefined);
        }
        abortRef.current = null;
      }
      if (parsedSource) {
        await resolveAndPreview(parsedSource, parsedCandidates);
      } else if (!controller.signal.aborted) {
        setPhase('source');
      }
    } catch (e) {
      abortRef.current = null;
      if (e instanceof GoogleAuthCancelledError) {
        setNotice('Google connection cancelled. Nothing was imported.');
      } else {
        setError(
          `${(e as Error).message || 'Google import failed.'} — you can import a Takeout / CSV / GeoJSON file instead.`,
        );
        setShowFileHint(true);
      }
      setPhase('source');
    }
  }, [portabilityUnavailable, resetFlowState, resolveAndPreview]);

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

  const busy =
    phase === 'authorizing' || phase === 'polling' || phase === 'reading' || phase === 'resolving';
  const importableCount = plan.counts.imported + plan.counts.merged;

  return (
    <ScrollView
      style={styles.screen}
      contentContainerStyle={styles.content}
      keyboardShouldPersistTaps="handled"
    >
      {phase === 'source' && (
        <>
          <Text style={styles.title}>Import from Google Maps</Text>
          <Text style={styles.body}>
            Bring your Google Maps reviews and saved places into Polaris Maps. Import runs on this
            device; Polaris never stores your Google password or keeps OAuth tokens after the
            import.
          </Text>

          {notice ? <Text style={styles.notice}>{notice}</Text> : null}
          {error ? <Text style={styles.error}>{error}</Text> : null}

          <View style={styles.card}>
            <Text style={styles.cardTitle}>Connect Google (Reviews)</Text>
            <Text style={styles.cardBody}>
              Requests only your Maps reviews using Google's Data Portability API. Google Maps
              Starred places and Home/Work labels are restricted scopes and are not requested via
              OAuth — import those with a Takeout file below.
            </Text>
            {portabilityUnavailable ? (
              <Text style={styles.hint}>{portabilityUnavailable}</Text>
            ) : null}
            <Button
              title="Connect Google (Reviews)"
              onPress={handleConnectGoogle}
              disabled={Boolean(portabilityUnavailable)}
            />
          </View>

          <View style={styles.card}>
            <Text style={styles.cardTitle}>Import Takeout / CSV / GeoJSON File</Text>
            <Text style={styles.cardBody}>
              Works offline, with no Google account or regional eligibility. Pick a Google Takeout
              ZIP (Reviews.json, Saved/*.csv, *.geojson), a saved-places CSV, or a GeoJSON export.
            </Text>
            <Button title="Choose File" onPress={handlePickFile} variant="outline" />
            {showFileHint ? (
              <Button
                title="Choose a Takeout / CSV / GeoJSON file"
                onPress={handlePickFile}
                size="sm"
              />
            ) : null}
          </View>

          {lastBatch ? (
            <View style={styles.card}>
              <Text style={styles.cardTitle}>Last import</Text>
              <Text style={styles.cardBody}>
                {lastBatch.counts.imported} added · {lastBatch.counts.merged} merged ·{' '}
                {lastBatch.counts.unresolved} without coordinates · {lastBatch.counts.skipped}{' '}
                skipped
              </Text>
              <Button
                title="Undo last import"
                onPress={() => handleUndo(lastBatch.importBatchId)}
                variant="outline"
              />
            </View>
          ) : null}
        </>
      )}

      {busy && (
        <>
          <Text style={styles.title}>
            {phase === 'authorizing'
              ? 'Connecting to Google…'
              : phase === 'polling'
                ? 'Preparing your Google reviews export…'
                : phase === 'reading'
                  ? 'Reading your archive…'
                  : 'Matching coordinates…'}
          </Text>
          {phase === 'polling' ? (
            <Text style={styles.body}>
              Export status: {jobState ?? 'IN_PROGRESS'}. You can leave this screen open while
              Google prepares the archive; we will reset the grant as soon as it finishes.
            </Text>
          ) : null}
          {phase === 'resolving' ? (
            <Text style={styles.body}>
              {progress.done} of {progress.total} places checked. Missing coordinates are looked up
              one at a time; you can cancel and finish later.
            </Text>
          ) : null}
          {notice ? <Text style={styles.notice}>{notice}</Text> : null}
          <Button title="Cancel" onPress={handleCancelWork} variant="outline" />
        </>
      )}

      {phase === 'preview' && (
        <>
          <Text style={styles.title}>Preview import</Text>
          <Text style={styles.body}>
            {candidates.length} parsed · {plan.counts.imported} new · {plan.counts.merged} merged ·{' '}
            {plan.counts.skipped} duplicates skipped · {plan.counts.unresolved} need a location
          </Text>
          {error ? <Text style={styles.error}>{error}</Text> : null}

          <Text style={styles.sectionTitle}>Sample items</Text>
          <View style={styles.card}>
            {candidates.slice(0, 5).map((candidate) => (
              <View key={candidate.id} style={styles.row}>
                <Text style={styles.rowTitle} numberOfLines={1}>
                  {candidate.name}
                </Text>
                <Text style={styles.rowMeta} numberOfLines={1}>
                  {candidate.address ?? candidate.googleMapsUrl ?? 'No address'}
                  {candidate.rating ? ` · ${candidate.rating}★` : ''}
                </Text>
              </View>
            ))}
          </View>

          <Text style={styles.sectionTitle}>Duplicates</Text>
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
                  <View style={[styles.radio, selected && styles.radioSelected]} />
                  <View style={styles.optionText}>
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
                  style={[styles.optionRow, preserveSourceLists && styles.optionRowSelected]}
                >
                  <View style={[styles.radio, preserveSourceLists && styles.radioSelected]} />
                  <View style={styles.optionText}>
                    <Text style={styles.rowTitle}>Keep Google Maps lists separate</Text>
                    <Text style={styles.rowMeta} numberOfLines={3}>
                      {sourceListNames.join(', ')}
                    </Text>
                  </View>
                </Pressable>
                <Text style={styles.hint}>
                  Existing lists with the same name are reused; new lists stay separate in Polaris
                  Maps and can be undone with this import.
                </Text>
              </View>
            </>
          ) : null}

          <Text style={styles.sectionTitle}>
            {preserveActive ? 'Fallback list for unsorted places' : 'Save to list'}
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
                    <Text style={styles.chipText}>
                      {list.emoji ?? '📍'} {list.name}
                    </Text>
                  </Pressable>
                );
              })}
              <Pressable
                onPress={() => setTargetListId(undefined)}
                style={[styles.chip, targetListId === undefined && styles.chipSelected]}
              >
                <Text style={styles.chipText}>+ New list</Text>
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
                These rows had no coordinates or had [0, 0]. Enter coordinates manually to include
                them, or skip them — they will not be imported without a location.
              </Text>
              {plan.unresolved.map((candidate) => (
                <View key={candidate.id} style={styles.card}>
                  <Text style={styles.rowTitle}>{candidate.name}</Text>
                  <Text style={styles.rowMeta}>{candidate.address ?? 'No address'}</Text>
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
                      title="Use coordinates"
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

          <View style={styles.buttonRow}>
            <Button title="Back" onPress={handleStartOver} variant="ghost" />
            <Button
              title={`Import ${importableCount} place${importableCount === 1 ? '' : 's'}`}
              onPress={handleApply}
              disabled={importableCount === 0}
            />
          </View>
          {plan.counts.unresolved > 0 ? (
            <Text style={styles.hint}>
              {plan.counts.unresolved} item{plan.counts.unresolved === 1 ? '' : 's'} without
              coordinates will be left out of this import.
            </Text>
          ) : null}
          {preserveActive ? (
            <Text style={styles.hint}>
              Places with a Google Maps list go to a matching list; others go to the fallback list
              above.
            </Text>
          ) : null}
        </>
      )}

      {phase === 'summary' && batch && (
        <>
          <Text style={styles.title}>Import complete</Text>
          <Text style={styles.body}>
            {batch.counts.imported} added · {batch.counts.merged} merged · {batch.counts.unresolved}{' '}
            unresolved · {batch.counts.skipped} skipped
          </Text>
          <Text style={styles.hint}>
            Source: {batch.source}
            {batch.authorizationReset ? ' · Google grant reset' : ''}
          </Text>
          {batch.createdListNames && batch.createdListNames.length > 0 ? (
            <Text style={styles.hint}>
              {batch.createdListNames.length === 1 ? 'List created' : 'Lists created'}:{' '}
              {batch.createdListNames.join(', ')}
            </Text>
          ) : null}
          <View style={styles.card}>
            <Button title="Undo this import" onPress={() => handleUndo(batch.importBatchId)} />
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
}) {
  const cardBg =
    colors.surface ?? colors.card ?? (colors.background === '#000000' ? '#1C1C1E' : '#FFFFFF');
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: colors.background },
    content: { padding: spacing.md, paddingBottom: spacing.xxl, gap: spacing.sm },
    title: { ...typography.h2, color: colors.text },
    body: { ...typography.body, color: colors.textSecondary },
    hint: { ...typography.caption, color: colors.textSecondary },
    notice: { ...typography.body, color: colors.primary },
    error: { ...typography.body, color: colors.error ?? '#FF453A' },
    sectionTitle: { ...typography.h3, color: colors.text, marginTop: spacing.sm },
    card: {
      backgroundColor: cardBg,
      borderRadius: borderRadius.lg,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      padding: spacing.md,
      gap: spacing.sm,
    },
    cardTitle: { ...typography.h3, color: colors.text },
    cardBody: { ...typography.body, color: colors.textSecondary },
    row: {
      paddingVertical: spacing.xs,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.border,
    },
    rowTitle: { ...typography.body, color: colors.text, fontWeight: '600' },
    rowMeta: { ...typography.caption, color: colors.textSecondary },
    optionRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingVertical: spacing.xs,
    },
    optionRowSelected: { opacity: 1 },
    optionText: { flex: 1 },
    radio: {
      width: 20,
      height: 20,
      borderRadius: 10,
      borderWidth: 2,
      borderColor: colors.border,
    },
    radioSelected: { borderColor: colors.primary, backgroundColor: colors.primary },
    chips: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
    chip: {
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xs,
      borderRadius: borderRadius.full ?? 999,
      borderWidth: 1,
      borderColor: colors.border,
    },
    chipSelected: { borderColor: colors.primary },
    chipText: { ...typography.caption, color: colors.text },
    input: {
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: borderRadius.md,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xs,
      color: colors.text,
    },
    buttonRow: { flexDirection: 'row', gap: spacing.sm, flexWrap: 'wrap', alignItems: 'center' },
  });
}

export default GoogleMapsImportFlow;
