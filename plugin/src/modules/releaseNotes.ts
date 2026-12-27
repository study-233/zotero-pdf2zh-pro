export interface ReleaseNote {
    id: string;
    message: string;
    cardMessage?: string;
    priority: number;
}
export interface ReleaseSummary {
    version: string;
    notes: ReleaseNote[];
}
export interface ReleaseNoticeState {
    version: string;
    shown: string[];
}

// Explicit versions make a forgotten release review detectable in CI.
// Archive this entry and add an empty entry for releases with no user-facing news.
export const releaseSummaries: ReleaseSummary[] = [
    {
        version: "1.9.1",
        notes: [
            {
                id: "chatgpt-login",
                message: "release-chatgpt",
                priority: 0,
            },
            {
                id: "selection-tabs",
                message: "release-selection",
                priority: 1,
            },
            {
                id: "task-feedback",
                message: "release-tasks",
                priority: 2,
            },
        ],
    },
    {
        version: "1.9.2",
        notes: [
            {
                id: "task-recovery",
                message: "release-task-recovery",
                priority: 0,
            },
            {
                id: "task-record-protection",
                message: "release-task-record-protection",
                priority: 1,
            },
            {
                id: "memory-background-sync",
                message: "release-memory-background-sync",
                priority: 2,
            },
        ],
    },
    {
        version: "1.9.3",
        notes: [
            {
                id: "task-settings-layout",
                message: "release-task-settings-layout",
                cardMessage: "release-card-task-settings-layout",
                priority: 0,
            },
            {
                id: "translated-attachment-tag",
                message: "release-translated-attachment-tag",
                cardMessage: "release-card-translated-attachment-tag",
                priority: 1,
            },
            {
                id: "diagnostic-request-evidence",
                message: "release-diagnostic-request-evidence",
                cardMessage: "release-card-diagnostic-request-evidence",
                priority: 2,
            },
        ],
    },
    {
        version: "1.9.4",
        notes: [
            {
                id: "service-upgrade-data-protection",
                message: "release-service-upgrade-data-protection",
                cardMessage: "release-card-service-upgrade-data-protection",
                priority: 0,
            },
        ],
    },
    {
        version: "1.9.5",
        notes: [
            {
                id: "recommended-translation-defaults",
                message: "release-recommended-translation-defaults",
                cardMessage: "release-card-recommended-translation-defaults",
                priority: 0,
            },
            {
                id: "mimo-glm-providers",
                message: "release-mimo-glm-providers",
                cardMessage: "release-card-mimo-glm-providers",
                priority: 1,
            },
            {
                id: "pdf-placeholder-repair",
                message: "release-pdf-placeholder-repair",
                cardMessage: "release-card-pdf-placeholder-repair",
                priority: 2,
            },
        ],
    },
    {
        version: "1.9.6",
        notes: [
            {
                id: "mac-apple-silicon-runtime",
                message: "release-mac-apple-silicon-runtime",
                cardMessage: "release-card-mac-apple-silicon-runtime",
                priority: 0,
            },
            {
                id: "document-format-export",
                message: "release-document-format-export",
                cardMessage: "release-card-document-format-export",
                priority: 1,
            },
            {
                id: "windows-relocation-data",
                message: "release-windows-relocation-data",
                cardMessage: "release-card-windows-relocation-data",
                priority: 2,
            },
        ],
    },
    {
        version: "1.9.7",
        notes: [
            {
                id: "pdf-preprocessing-reuse",
                message: "release-pdf-preprocessing-reuse",
                cardMessage: "release-card-pdf-preprocessing-reuse",
                priority: 2,
            },
            {
                id: "code-sequence-preservation",
                message: "release-code-sequence-preservation",
                cardMessage: "release-card-code-sequence-preservation",
                priority: 2,
            },
        ],
    },
    {
        version: "1.9.8",
        notes: [
            {
                id: "managed-translation-engine",
                message: "release-managed-engine",
                cardMessage: "release-card-managed-engine",
                priority: 0,
            },
            {
                id: "page-range-trial",
                message: "release-page-trial",
                cardMessage: "release-card-page-trial",
                priority: 1,
            },
            {
                id: "source-lookup-bilingual-notes",
                message: "release-reading-tools",
                cardMessage: "release-card-reading-tools",
                priority: 2,
            },
        ],
    },
    {
        version: "1.9.9",
        notes: [
            {
                id: "backend-installation-management",
                message: "release-backend-management",
                cardMessage: "release-card-backend-management",
                priority: 0,
            },
            {
                id: "windows-arm64-installation",
                message: "release-windows-arm64",
                cardMessage: "release-card-windows-arm64",
                priority: 1,
            },
            {
                id: "homebrew-backend-updates",
                message: "release-homebrew-updates",
                cardMessage: "release-card-homebrew-updates",
                priority: 2,
            },
        ],
    },
    {
        version: "1.9.10",
        notes: [
            {
                id: "zotero-11-windows",
                message: "release-zotero-11",
                cardMessage: "release-card-zotero-11",
                priority: 0,
            },
            {
                id: "reader-window-selection",
                message: "release-reader-window",
                cardMessage: "release-card-reader-window",
                priority: 1,
            },
        ],
    },
    {
        version: "1.9.11",
        notes: [
            {
                id: "duplicate-ocr-text",
                message: "release-duplicate-ocr",
                cardMessage: "release-card-duplicate-ocr",
                priority: 0,
            },
            {
                id: "table-numbers",
                message: "release-table-numbers",
                cardMessage: "release-card-table-numbers",
                priority: 1,
            },
        ],
    },
];

export function compareVersions(a: string, b: string): number {
    const left = a.split(".").map(Number),
        right = b.split(".").map(Number);
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
        const diff = (left[i] || 0) - (right[i] || 0);
        if (diff) return Math.sign(diff);
    }
    return 0;
}

export function readReleaseState(raw: unknown): ReleaseNoticeState | undefined {
    try {
        const state = JSON.parse(String(raw || ""));
        if (
            !/^\d+\.\d+\.\d+$/.test(state.version) ||
            !Array.isArray(state.shown) ||
            state.shown.some((id: unknown) => typeof id !== "string")
        )
            return;
        return state;
    } catch {
        return;
    }
}

export function pendingReleaseNotes(
    summaries: ReleaseSummary[],
    current: string,
    state: ReleaseNoticeState | undefined,
    fresh: boolean,
): ReleaseNote[] {
    if (fresh || (state && compareVersions(current, state.version) <= 0))
        return [];
    return summaries
        .filter(
            (release) =>
                compareVersions(release.version, current) <= 0 &&
                (state
                    ? compareVersions(release.version, state.version) > 0
                    : release.version === current),
        )
        .flatMap((release) =>
            release.notes.map((note) => ({
                ...note,
                version: release.version,
            })),
        )
        .filter((note) => !state?.shown.includes(note.id))
        .sort(
            (a, b) =>
                a.priority - b.priority ||
                compareVersions(b.version, a.version),
        )
        .slice(0, 3);
}

export function completeReleaseNotice(
    current: string,
    previous: ReleaseNoticeState | undefined,
    notes: ReleaseNote[],
): ReleaseNoticeState {
    return {
        version:
            previous && compareVersions(previous.version, current) > 0
                ? previous.version
                : current,
        shown: Array.from(
            new Set([...(previous?.shown || []), ...notes.map((n) => n.id)]),
        ),
    };
}
