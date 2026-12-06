import { timingSafeEqual } from 'node:crypto';
import { ERROR_CODES } from '../constants/errors.mjs';
import { formatAttendance } from '../database/dynamo.mjs';
import { AppError } from './response.mjs';

export function safeCodeMatch(input, expected) {
  if (typeof input !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(input);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const MAX_HEATMAP_DAYS = 731;

function previousDateIso(dateIso) {
  const d = new Date(`${dateIso}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

function nextDateIso(dateIso) {
  const d = new Date(`${dateIso}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

function computeLevel(count) {
  if (count <= 0) return 0;
  if (count === 1) return 1;
  if (count === 2) return 2;
  if (count === 3) return 3;
  return 4;
}

export function assertValidDateRange(startDate, endDate, maxDays = MAX_HEATMAP_DAYS) {
  const spanDays =
    Math.round(
      (new Date(`${endDate}T00:00:00.000Z`).getTime() -
        new Date(`${startDate}T00:00:00.000Z`).getTime()) /
        86400000
    ) + 1;
  if (!Number.isFinite(spanDays) || spanDays < 1 || spanDays > maxDays) {
    throw new AppError(
      400,
      ERROR_CODES.INVALID_INPUT,
      `Date range must be between 1 and ${maxDays} days`
    );
  }
}

/**
 * Builds GitHub/LeetCode-style daily heatmap buckets and streak stats from attendance items.
 */
export function buildAttendanceProgress(items, startDate, endDate) {
  assertValidDateRange(startDate, endDate);

  const checkIns = (items || []).map(formatAttendance);
  const countsByDate = new Map();

  for (const item of checkIns) {
    if (!item?.date) continue;
    countsByDate.set(item.date, (countsByDate.get(item.date) || 0) + 1);
  }

  const heatmap = [];
  let cursor = startDate;
  while (cursor <= endDate) {
    const count = countsByDate.get(cursor) || 0;
    heatmap.push({
      date: cursor,
      count,
      level: computeLevel(count),
    });
    cursor = nextDateIso(cursor);
  }

  const sortedActiveDates = [...countsByDate.keys()].sort();
  let longestStreak = 0;
  let running = 0;
  let prev = null;

  for (const date of sortedActiveDates) {
    if (prev && nextDateIso(prev) === date) {
      running += 1;
    } else {
      running = 1;
    }
    if (running > longestStreak) {
      longestStreak = running;
    }
    prev = date;
  }

  // Current streak counts backward from endDate (today) or yesterday if not checked in yet today
  let currentStreak = 0;
  let streakCursor = countsByDate.has(endDate) ? endDate : previousDateIso(endDate);
  while (countsByDate.has(streakCursor)) {
    currentStreak += 1;
    streakCursor = previousDateIso(streakCursor);
  }

  const recentCheckIns = [...checkIns].sort((a, b) =>
    String(b.checkedInAt || b.date).localeCompare(String(a.checkedInAt || a.date))
  );

  return {
    heatmap,
    stats: {
      totalCheckIns: checkIns.length,
      activeDays: countsByDate.size,
      currentStreak,
      longestStreak,
      lastCheckInAt: recentCheckIns[0]?.checkedInAt ?? null,
    },
    recentCheckIns: recentCheckIns.slice(0, 30),
  };
}
