import React, { memo } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Image } from 'expo-image';
import { Ionicons } from '@expo/vector-icons';
import { getPoiCategory } from '../../utils/poiCategories';
import { formatDistance } from '../../utils/units';
import { borderRadius, spacing, typography } from '../../constants/theme';
import { useTheme } from '../../contexts/ThemeContext';
import { useThemedStyles, type Theme } from '../../hooks/useThemedStyles';
import { usePlaceThumbnail } from '../../hooks/usePlaceThumbnail';
import { usePlaceMatch } from '../../hooks/usePlaceMatch';
import { MatchScoreBadge } from '../match/MatchScoreBadge';
import { attributesFromOsmPoi } from '../../services/match/placeMatchAttributes';
import type { UnifiedSearchResult } from '../../services/search/unifiedSearch';

interface SearchResultRowProps {
  result: UnifiedSearchResult;
  onPress: (result: UnifiedSearchResult) => void;
}

function priceLabel(level: number): string {
  return '$'.repeat(Math.max(1, Math.min(4, Math.round(level))));
}

/**
 * Rich search result row: category icon or lazily loaded photo, name, subtitle,
 * and optional rating / open-now / price / distance with graceful omission.
 */
export const SearchResultRow = memo(function SearchResultRow({
  result,
  onPress,
}: SearchResultRowProps) {
  const styles = useThemedStyles(createStyles);
  const { colors } = useTheme();
  const thumbnailUrl = usePlaceThumbnail(result);
  const isStation = result.osmType === 'railway' || result.osmSubtype === 'station';
  const { icon, color } = getPoiCategory(result.osmType ?? '', result.osmSubtype ?? '');

  const subtitleParts: string[] = [];
  if (isStation) subtitleParts.push('Transit Station');
  if (result.brand && result.brand !== result.name) subtitleParts.push(result.brand);
  if (result.city) subtitleParts.push(result.city);
  const subtitle = subtitleParts.length > 0 ? subtitleParts.join(' · ') : result.subtitle;
  // The category the row is filed under: a station, or the POI's own subtype
  // ("Cafe", "Hardware Store"). The icon in front of the subtitle makes it
  // readable at a glance instead of only as text.
  const categoryIcon = isStation
    ? ('train' as keyof typeof Ionicons.glyphMap)
    : (icon as keyof typeof Ionicons.glyphMap);
  const hasDistance = result.distanceKm > 0;
  const matchAttributes = React.useMemo(
    () => (result.poi ? attributesFromOsmPoi(result.poi) : null),
    [result.poi],
  );
  const match = usePlaceMatch(matchAttributes);

  return (
    <Pressable
      style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
      onPress={() => onPress(result)}
      accessibilityRole="button"
      accessibilityLabel={[
        result.name,
        subtitle,
        result.rating != null ? `${result.rating.toFixed(1)} stars` : null,
        result.openNow === false ? 'closed' : result.openNow === true ? 'open' : null,
        match.hasScore && match.result ? `${match.result.score} percent match` : null,
        hasDistance ? `${formatDistance(result.distanceKm * 1000)} away` : null,
      ]
        .filter(Boolean)
        .join(', ')}
    >
      <View style={[styles.iconWrap, { backgroundColor: `${color}22` }]}>
        {thumbnailUrl ? (
          <Image
            source={{ uri: thumbnailUrl }}
            style={styles.thumbnail}
            contentFit="cover"
            cachePolicy="memory-disk"
            transition={180}
            recyclingKey={thumbnailUrl}
            accessibilityIgnoresInvertColors
            testID="search-result-thumbnail"
          />
        ) : (
          <Ionicons
            name={isStation ? 'train' : (icon as keyof typeof Ionicons.glyphMap)}
            size={20}
            color={color}
          />
        )}
      </View>

      <View style={styles.body}>
        <Text style={styles.name} numberOfLines={1}>
          {result.name}
        </Text>
        {subtitle ? (
          <View style={styles.subtitleRow}>
            <Ionicons
              name={categoryIcon}
              size={12}
              color={color}
              accessibilityElementsHidden
              importantForAccessibility="no"
            />
            <Text style={styles.subtitle} numberOfLines={1}>
              {subtitle}
            </Text>
          </View>
        ) : null}
        <View style={styles.metaRow}>
          {result.rating != null ? (
            <View style={styles.metaItem}>
              <Ionicons name="star" size={12} color="#FFB300" />
              <Text style={styles.metaText}>{result.rating.toFixed(1)}</Text>
            </View>
          ) : null}
          {result.openNow === true ? (
            <Text style={[styles.metaText, styles.open]}>Open</Text>
          ) : result.openNow === false ? (
            <Text style={[styles.metaText, styles.closed]}>Closed</Text>
          ) : null}
          {result.priceLevel != null ? (
            <Text style={styles.metaText}>{priceLabel(result.priceLevel)}</Text>
          ) : null}
          {match.hasScore && match.result ? (
            <MatchScoreBadge
              domain={match.domain}
              vibeId={match.vibeId}
              result={match.result}
              compact
              showVibe
            />
          ) : null}
          {hasDistance ? (
            <Text style={styles.metaText}>{formatDistance(result.distanceKm * 1000)}</Text>
          ) : null}
        </View>
      </View>

      <Ionicons name="chevron-forward" size={16} color={colors.textSecondary} />
    </Pressable>
  );
});

const createStyles = ({ colors }: Theme) =>
  StyleSheet.create({
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm + 2,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.border + '30',
    },
    rowPressed: { opacity: 0.7 },
    iconWrap: {
      width: 44,
      height: 44,
      borderRadius: borderRadius.md,
      borderCurve: 'continuous',
      overflow: 'hidden',
      alignItems: 'center',
      justifyContent: 'center',
      marginRight: spacing.sm + 2,
    },
    thumbnail: { width: 44, height: 44 },
    body: { flex: 1, marginRight: spacing.sm },
    name: { ...typography.body, color: colors.text, fontWeight: '500' },
    subtitleRow: { flexDirection: 'row', alignItems: 'center', gap: 4, marginTop: 2 },
    subtitle: { ...typography.caption, color: colors.textSecondary, flexShrink: 1 },
    metaRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 3 },
    metaItem: { flexDirection: 'row', alignItems: 'center', gap: 2 },
    metaText: { ...typography.caption, color: colors.textSecondary },
    open: { color: '#2E7D32', fontWeight: '600' },
    closed: { color: '#C62828', fontWeight: '600' },
  });
