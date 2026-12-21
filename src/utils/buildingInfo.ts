/** Human-readable summary for an Overture building's physical attributes. */

export interface BuildingSummaryInput {
  className?: string;
  subtype?: string;
  heightMeters?: number;
  floors?: number;
  roofShape?: string;
}

function titleCase(value: string): string {
  return value
    .replace(/[_-]+/g, ' ')
    .trim()
    .split(/\s+/)
    .map((word) => (word.length > 0 ? word[0].toUpperCase() + word.slice(1) : word))
    .join(' ');
}

export function formatBuildingSummary(building: BuildingSummaryInput): string | null {
  const parts: string[] = [];
  const labels = [building.className, building.subtype]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .map(titleCase)
    .filter((value, index, all) => all.indexOf(value) === index);
  if (labels.length > 0) parts.push(labels.join(' · '));
  if (
    typeof building.floors === 'number' &&
    Number.isFinite(building.floors) &&
    building.floors > 0
  ) {
    const floors = Math.round(building.floors);
    parts.push(`${floors} ${floors === 1 ? 'floor' : 'floors'}`);
  }
  if (
    typeof building.heightMeters === 'number' &&
    Number.isFinite(building.heightMeters) &&
    building.heightMeters > 0
  ) {
    const height = Math.round(building.heightMeters);
    parts.push(`${height} m tall`);
  }
  if (typeof building.roofShape === 'string' && building.roofShape.trim().length > 0) {
    parts.push(`${titleCase(building.roofShape)} roof`);
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}
