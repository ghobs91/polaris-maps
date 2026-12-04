import React, { memo, useState } from 'react';
import { View, Text, StyleSheet, Pressable } from 'react-native';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { colors, spacing, typography, borderRadius } from '../../constants/theme';
import { ReviewPhotoGallery } from './ReviewPhotoGallery';
import {
  containsObjectionableLanguage,
  MASKED_CONTENT_PLACEHOLDER,
} from '../../services/moderation/contentFilter';
import type { Review } from '../../models/review';

interface ReviewCardProps {
  review: Review;
  onReportPhoto?: (reviewId: string, hash: string) => void;
  onHidePhoto?: (reviewId: string, hash: string) => void;
  /** Opens the report sheet (Guideline 1.2). Omitted for reviews we cannot report. */
  onReport?: (review: Review) => void;
  /** Blocks the reviewer, hiding all of their reviews. */
  onBlock?: (review: Review) => void;
}

export const ReviewCard = memo(function ReviewCard({
  review,
  onReportPhoto,
  onHidePhoto,
  onReport,
  onBlock,
}: ReviewCardProps) {
  const [revealed, setRevealed] = useState(false);
  const date = new Date(review.createdAt * 1000);
  const dateStr = date.toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });

  const isMangrove = review.source === 'mangrove';
  const isAtproto = review.source === 'atproto';
  const masked = !revealed && containsObjectionableLanguage(review.text ?? '');
  const canReport = Boolean(onReport && review.signature && !review.pendingPublish);
  const authorLabel = isMangrove
    ? shortenReviewerId(review.authorHandle ?? review.authorPubkey)
    : isAtproto
      ? (review.authorHandle ?? review.authorPubkey)
      : 'Anonymous';
  const authorIcon = isMangrove ? 'fingerprint' : isAtproto ? 'butterfly' : 'incognito';
  const authorColor = isAtproto ? '#0085FF' : colors.textSecondary;
  const rating = Math.min(Math.max(Math.round(review.rating), 0), 5);
  // A Mangrove review may carry only an opinion; it has no stars to show.
  const provenance = review.pendingPublish
    ? ' · only on this device'
    : isMangrove
      ? ' · Mangrove Reviews'
      : isAtproto
        ? ' · Bluesky'
        : ' · local';

  return (
    <View style={styles.card}>
      <View style={styles.header}>
        {rating > 0 ? (
          <Text style={styles.stars}>
            {'★'.repeat(rating)}
            {'☆'.repeat(5 - rating)}
          </Text>
        ) : (
          <Text style={styles.noRating}>No rating</Text>
        )}
        <Text style={styles.date}>{dateStr}</Text>
      </View>

      {review.text &&
        (masked ? (
          <View style={styles.maskedRow}>
            <Text style={[styles.maskedText, { color: colors.textSecondary }]}>
              {MASKED_CONTENT_PLACEHOLDER}
            </Text>
            <Pressable onPress={() => setRevealed(true)} hitSlop={8} accessibilityRole="button">
              <Text style={styles.action}>Show</Text>
            </Pressable>
          </View>
        ) : (
          <Text style={styles.body}>{review.text}</Text>
        ))}

      {review.media && review.media.length > 0 && (
        <ReviewPhotoGallery
          media={review.media}
          onReportPhoto={onReportPhoto ? (hash) => onReportPhoto(review.id, hash) : undefined}
          onHidePhoto={onHidePhoto ? (hash) => onHidePhoto(review.id, hash) : undefined}
        />
      )}

      <View style={styles.authorRow}>
        <MaterialCommunityIcons name={authorIcon} size={14} color={authorColor} />
        <Text style={[styles.author, { color: authorColor }]}>{authorLabel}</Text>
        <Text style={styles.signed}>{provenance}</Text>
      </View>

      {(canReport || onBlock) && (
        <View style={styles.actions}>
          {canReport && (
            <Pressable onPress={() => onReport?.(review)} hitSlop={8} accessibilityRole="button">
              <Text style={styles.action}>Report</Text>
            </Pressable>
          )}
          {onBlock && (
            <Pressable onPress={() => onBlock(review)} hitSlop={8} accessibilityRole="button">
              <Text style={[styles.action, styles.destructive]}>Block reviewer</Text>
            </Pressable>
          )}
        </View>
      )}
    </View>
  );
});

function shortenReviewerId(reviewerId: string): string {
  const prefix = 'did:key:';
  const body = reviewerId.startsWith(prefix) ? reviewerId.slice(prefix.length) : reviewerId;
  return body.length > 14 ? `${body.slice(0, 8)}…${body.slice(-4)}` : body;
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.surface,
    borderRadius: borderRadius.md,
    padding: spacing.md,
    marginBottom: spacing.sm,
    borderWidth: 1,
    borderColor: colors.border,
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: spacing.xs,
  },
  stars: {
    fontSize: 16,
    color: colors.warning,
  },
  noRating: {
    ...typography.caption,
    color: colors.textSecondary,
  },
  date: {
    ...typography.caption,
    color: colors.textSecondary,
  },
  body: {
    ...typography.body,
    color: colors.text,
    marginBottom: spacing.sm,
  },
  author: {
    ...typography.caption,
    color: colors.textSecondary,
    fontFamily: 'monospace',
  },
  authorRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  signed: {
    ...typography.caption,
    color: colors.textSecondary,
    fontSize: 11,
  },
  maskedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    marginBottom: spacing.sm,
  },
  maskedText: {
    ...typography.caption,
    flex: 1,
    fontStyle: 'italic',
  },
  actions: {
    flexDirection: 'row',
    gap: spacing.md,
    marginTop: spacing.sm,
  },
  action: {
    ...typography.caption,
    color: colors.primary,
  },
  destructive: {
    color: colors.error,
  },
});
