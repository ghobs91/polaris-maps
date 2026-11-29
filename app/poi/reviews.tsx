import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TextInput,
  Alert,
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
import { getMangroveIdentity } from '../../src/services/mangrove/mangroveIdentity';
import { MANGROVE_OPINION_MAX_LENGTH } from '../../src/services/mangrove/mangroveReviewService';
import { ReviewCard } from '../../src/components/poi/ReviewCard';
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

  const renderReviewItem = useCallback(
    ({ item }: { item: Review }) => (
      <ReviewCard review={item} onReportPhoto={handleReportPhoto} onHidePhoto={handleHidePhoto} />
    ),
    [handleReportPhoto, handleHidePhoto],
  );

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
            data={reviews}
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
});
