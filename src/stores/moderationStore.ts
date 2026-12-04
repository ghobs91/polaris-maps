import { create } from 'zustand';

import { storage } from '../services/storage/mmkv';

/**
 * Local moderation state: which reviewers this device has blocked, and which
 * reviews it has already reported (so a report cannot be spammed).
 *
 * Blocking is local-only on purpose — it is a personal "never show me this
 * person again" switch, not a global ban, and publishing block lists would leak
 * who reads which places.
 */

const STORAGE_KEY = 'moderation_v1';

interface ModerationSnapshot {
  blockedAuthors: string[];
  /** Review signature -> unix ms of the local report. */
  reportedSignatures: Record<string, number>;
}

interface ModerationState extends ModerationSnapshot {
  blockAuthor: (authorId: string) => void;
  unblockAuthor: (authorId: string) => void;
  isBlocked: (authorId: string) => boolean;
  markReported: (signature: string) => void;
  isReported: (signature: string) => boolean;
  clearModerationState: () => void;
}

function load(): ModerationSnapshot {
  const raw = storage.getString(STORAGE_KEY);
  if (!raw) return { blockedAuthors: [], reportedSignatures: {} };
  try {
    const parsed = JSON.parse(raw) as Partial<ModerationSnapshot>;
    return {
      blockedAuthors: Array.isArray(parsed.blockedAuthors) ? parsed.blockedAuthors : [],
      reportedSignatures:
        parsed.reportedSignatures && typeof parsed.reportedSignatures === 'object'
          ? parsed.reportedSignatures
          : {},
    };
  } catch {
    return { blockedAuthors: [], reportedSignatures: {} };
  }
}

function persist(snapshot: ModerationSnapshot): void {
  storage.set(STORAGE_KEY, JSON.stringify(snapshot));
}

const initial = load();

export const useModerationStore = create<ModerationState>()((set, get) => ({
  ...initial,

  blockAuthor: (authorId) => {
    const id = authorId.trim();
    if (!id || get().blockedAuthors.includes(id)) return;
    const blockedAuthors = [...get().blockedAuthors, id];
    persist({ blockedAuthors, reportedSignatures: get().reportedSignatures });
    set({ blockedAuthors });
  },

  unblockAuthor: (authorId) => {
    const blockedAuthors = get().blockedAuthors.filter((id) => id !== authorId);
    persist({ blockedAuthors, reportedSignatures: get().reportedSignatures });
    set({ blockedAuthors });
  },

  isBlocked: (authorId) => get().blockedAuthors.includes(authorId),

  markReported: (signature) => {
    const reportedSignatures = { ...get().reportedSignatures, [signature]: Date.now() };
    persist({ blockedAuthors: get().blockedAuthors, reportedSignatures });
    set({ reportedSignatures });
  },

  isReported: (signature) => Boolean(get().reportedSignatures[signature]),

  clearModerationState: () => {
    storage.delete(STORAGE_KEY);
    set({ blockedAuthors: [], reportedSignatures: {} });
  },
}));
