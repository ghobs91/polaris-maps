import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TextInput,
  Alert,
  Pressable,
  KeyboardAvoidingView,
  Platform,
} from 'react-native';
import { FlashList } from '@shopify/flash-list';
import { useLocalSearchParams } from 'expo-router';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import {
  getReviewsForPlace,
  createOrUpdateReview,
  reportReviewMedia,
  hideReviewMedia,
} from '../../src/services/poi/reviewService';
import {
  BLOCKED_TEXT_ERROR,
  REPORT_REASONS,
  blockReviewAuthor,
  reportReview,
  visibleReviews,
} from '../../src/services/moderation/moderationService';
import { containsObjectionableLanguage } from '../../src/services/moderation/contentFilter';
import type { MangroveAbuseReason } from '../../src/services/mangrove/mangroveReviewService';
import { getMangroveIdentity } from '../../src/services/mangrove/mangroveIdentity';
import { MANGROVE_OPINION_MAX_LENGTH } from '../../src/services/mangrove/mangroveReviewService';
import { ReviewCard } from '../../src/components/poi/ReviewCard';
import { BottomSheet } from '../../src/components/common/BottomSheet';
import { RatingWidget } from '../../src/components/poi/RatingWidget';
import { Button, LoadingSpinner, ErrorBoundary } from '../../src/components/common';
import { colors, spacing, typography, borderRadius } from '../../src/constants/theme';
import type { Review } from '../../src/models/review';
import type { PlaceReviewContext } from '../../src/models/review';

export default function ReviewsScreen() {
  const { id, osmId, name, lat, lng } = useLocalSearchParams<{
    id: string;
    osmId?: string;
    name?: string;
    lat?: string;
    lng?: string;
  }>();
  const [reviews, setReviews] = useState<Review[]>([]);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [rating, setRating] = useState(0);
  const [body, setBody] = useState('');
  const [reviewerId, setReviewerId] = useState<string | null>(null);
  const [reportTarget, setReportTarget] = useState<Review | null>(null);
  const [reporting, setReporting] = useState(false);
  // Guards a late background Mangrove merge from overwriting the list after
  // the user has navigated to a different place.
  const activeIdRef = useRef(id);

  const placeContext = useMemo((): PlaceReviewContext | undefined => {
    if (!id) return undefined;
    return {
      poiUuid: id,
      source: osmId ? 'osm' : 'polaris',
      osmId: osmId ?? undefined,
      name: name ?? undefined,
      lat: lat ? parseFloat(lat) : undefined,
      lng: lng ? parseFloat(lng) : undefined,
    };
  }, [id, osmId, name, lat, lng]);

  const canPublish = placeContext?.lat !== undefined && placeContext?.lng !== undefined;

  useEffect(() => {
    getMangroveIdentity()
      .then((identity) => setReviewerId(identity.reviewerId))
      .catch((error) => console.warn('Could not load the review identity:', error));
  }, []);

  const loadReviews = useCallback(async () => {
    if (!id) return;
    activeIdRef.current = id;
    setLoading(true);
    try {
      const data = await getReviewsForPlace(
        id,
        50,
        (nextReviews) => {
          if (activeIdRef.current === id) setReviews(nextReviews);
        },
        placeContext,
      );
      setReviews(data);
    } finally {
      setLoading(false);
    }
  }, [id, placeContext]);

  useEffect(() => {
    loadReviews();
  }, [loadReviews]);

  const handleSubmit = useCallback(async () => {
    if (!id) return;
    if (rating < 1) {
      Alert.alert('Rating Required', 'Please select a rating');
      return;
    }

    setSubmitting(true);
    try {
      if (body.trim() && containsObjectionableLanguage(body)) {
        Alert.alert('Review blocked', BLOCKED_TEXT_ERROR);
        return;
      }

      const review = await createOrUpdateReview(id, rating, body.trim() || undefined, placeContext);
      setRating(0);
      setBody('');
      await loadReviews();
      if (review.pendingPublish) {
        Alert.alert(
          'Saved on this device',
          'Mangrove Reviews is unreachable right now, so the review is kept here and will be published automatically.',
        );
      } else {
        Alert.alert('Review posted', 'Your review is now public on Mangrove Reviews.');
      }
    } catch (e) {
      Alert.alert('Error', (e as Error).message);
    } finally {
      setSubmitting(false);
    }
  }, [id, rating, body, placeContext, loadReviews]);

  const handleReportPhoto = useCallback(
    async (reviewId: string, hash: string) => {
      try {
        await reportReviewMedia(reviewId, hash);
        await loadReviews();
      } catch (e) {
        Alert.alert('Error', (e as Error).message);
      }
    },
    [loadReviews],
  );

  const handleHidePhoto = useCallback(
    async (reviewId: string, hash: string) => {
      try {
        await hideReviewMedia(reviewId, hash);
        await loadReviews();
      } catch (e) {
        Alert.alert('Error', (e as Error).message);
      }
    },
    [loadReviews],
  );

  const handleBlock = useCallback((review: Review) => {
    Alert.alert(
      'Block this reviewer?',
      'Their reviews will be hidden on this device. You can unblock them in Settings → Community & safety.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Block',
          style: 'destructive',
          onPress: () => {
            blockReviewAuthor(review.authorPubkey);
            setReviews((current) => visibleReviews(current));
          },
        },
      ],
    );
  }, []);

  const handleReport = useCallback((review: Review) => {
    setReportTarget(review);
  }, []);

  const submitReport = useCallback(
    async (reason: MangroveAbuseReason) => {
      const target = reportTarget;
      if (!target) return;
      setReporting(true);
      try {
        const outcome = await reportReview(target, reason);
        setReportTarget(null);
        Alert.alert(
          'Report sent',
          outcome === 'already_reported'
            ? 'You already reported this review. Our moderators have it.'
            : 'Thank you. The report goes to the Mangrove Reviews moderators, who remove content that breaks the community guidelines.',
        );
      } catch (e) {
        Alert.alert('Could not send report', (e as Error).message);
      } finally {
        setReporting(false);
      }
    },
    [reportTarget],
  );

  const renderReviewItem = useCallback(
    ({ item }: { item: Review }) => (
      <ReviewCard
        review={item}
        onReportPhoto={handleReportPhoto}
        onHidePhoto={handleHidePhoto}
        onReport={handleReport}
        onBlock={handleBlock}
      />
    ),
    [handleReportPhoto, handleHidePhoto, handleReport, handleBlock],
  );

  const visibleReviewList = useMemo(() => visibleReviews(reviews), [reviews]);

  return (
    <ErrorBoundary>
      <KeyboardAvoidingView
        style={styles.container}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        keyboardVerticalOffset={100}
      >
        <View style={styles.composeSection}>
          <Text style={styles.composeTitle}>Write a Review</Text>

          {reviewerId ? (
            <View style={styles.identityBanner}>
              <MaterialCommunityIcons name="fingerprint" size={14} color={colors.textSecondary} />
              <Text style={[styles.identityText, { color: colors.textSecondary }]}>
                Signing as {shortenReviewerId(reviewerId)}
              </Text>
            </View>
          ) : null}

          {canPublish ? null : (
            <Text style={[styles.identityText, { color: colors.textSecondary }]}>
              This place has no coordinates yet, so the review stays on this device.
            </Text>
          )}

          <RatingWidget value={rating} onChange={setRating} size={36} />
          <TextInput
            style={styles.bodyInput}
            value={body}
            onChangeText={setBody}
            placeholder="Share your experience (optional)"
            placeholderTextColor={colors.textSecondary}
            multiline
            numberOfLines={3}
            maxLength={MANGROVE_OPINION_MAX_LENGTH}
          />
          <Button
            title={submitting ? 'Submitting…' : 'Submit Review'}
            onPress={handleSubmit}
            variant="primary"
            disabled={submitting || rating < 1}
          />
        </View>

        <View style={styles.divider} />

        {loading ? (
          <View style={styles.center}>
            <LoadingSpinner size="large" />
          </View>
        ) : (
          <FlashList
            data={visibleReviewList}
            keyExtractor={(item) => `${item.poiUuid}-${item.authorPubkey}`}
            renderItem={renderReviewItem}
            contentContainerStyle={styles.listContent}
            ListEmptyComponent={
              <View style={styles.center}>
                <Text style={styles.emptyText}>No reviews yet. Be the first!</Text>
              </View>
            }
          />
        )}

        <BottomSheet visible={reportTarget !== null} onClose={() => setReportTarget(null)}>
          <View style={styles.reportSheet}>
            <Text style={styles.reportTitle}>Report this review</Text>
            <Text style={[styles.reportHint, { color: colors.textSecondary }]}>
              Reports are published to Mangrove Reviews, the public review network this app uses.
            </Text>
            {REPORT_REASONS.map((reason) => (
              <Pressable
                key={reason.id}
                disabled={reporting}
                onPress={() => submitReport(reason.id)}
                style={styles.reportRow}
                accessibilityRole="button"
              >
                <Text style={styles.reportRowText}>{reason.label}</Text>
              </Pressable>
            ))}
          </View>
        </BottomSheet>
      </KeyboardAvoidingView>
    </ErrorBoundary>
  );
}

function shortenReviewerId(reviewerId: string): string {
  const prefix = 'did:key:';
  const body = reviewerId.startsWith(prefix) ? reviewerId.slice(prefix.length) : reviewerId;
  return body.length > 14 ? `${body.slice(0, 8)}…${body.slice(-4)}` : body;
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  composeSection: { padding: spacing.lg, gap: spacing.sm },
  composeTitle: { ...typography.subtitle, color: colors.text },
  bodyInput: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: borderRadius.md,
    padding: spacing.sm,
    ...typography.body,
    color: colors.text,
    backgroundColor: colors.surface,
    minHeight: 80,
    textAlignVertical: 'top',
  },
  divider: { height: 1, backgroundColor: colors.border, marginHorizontal: spacing.lg },
  listContent: { padding: spacing.lg },
  center: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: spacing.xl },
  emptyText: { ...typography.body, color: colors.textSecondary },
  identityBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  identityText: {
    ...typography.caption,
  },
  reportSheet: {
    padding: spacing.lg,
    gap: spacing.sm,
  },
  reportTitle: {
    ...typography.subtitle,
    color: colors.text,
  },
  reportHint: {
    ...typography.caption,
    marginBottom: spacing.sm,
  },
  reportRow: {
    paddingVertical: spacing.md,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
  },
  reportRowText: {
    ...typography.body,
    color: colors.text,
  },
});
