import { ensureEngine } from "./managedEngine";
import { config } from "../../package.json";
import { PDF2zhHelperFactory } from "./pdf2zhHelper";
import { loadGlossaryEntries } from "./glossaryStore";
import {
    readSourceBinding,
    isOriginalSide,
    matchSourceParagraphs,
    openSourcePage,
    clearSourceReturnControls,
} from "./sourceLookup";
import {
    pageGlyphs,
    paragraphPosition,
    selectedParagraphs,
    markParagraph,
} from "./sourcePosition";
import type { SourceBinding } from "./sourceLookup";
import { sourceSentences } from "./sourceSentence";
import { saveSelectionNote } from "./selectionNote";
import { recordDiagnostic } from "./diagnostics";
import { getPref, setPref } from "../utils/prefs";
import { getString } from "../utils/locale";
import { errorNotice } from "./userNotice";

import { loadProfiles } from "./profileStore";
import { profileLabel } from "./llmApiManager";
import { createSelectionRequest, SelectionRequest } from "./selectionRequest";
import { watchSelectionDocuments } from "./selectionEvents";
import { getSelectionContext } from "./selectionContext";
import type { DictionaryEntry } from "./selectionDictionaryStore";
import {
    checkedContextMeaning,
    contextCopyText,
    type ContextMeaning,
} from "./selectionFormatting";
import { createDictionaryRequest } from "./selectionDictionaryService";
import { stopSelectionAudio } from "./selectionAudio";
import {
    saveFavorite,
    deleteFavorite,
    findFavoriteId,
    favoriteLibrary,
    type SelectionFavorite,
} from "./selectionFavorites";
import {
    registerFavoritesPane,
    unregisterFavoritesPane,
    openFavoritesPane,
} from "./selectionFavoritesPane";
import {
    selectionElement,
    SelectionResult,
    type SelectionAction,
    SelectionLearning,
    SelectionControls,
} from "./selectionPopup";
import { createSelectionView, type SelectionView } from "./selectionView";
import {
    registerSelectionPane,
    unregisterSelectionPane,
} from "./selectionPane";

class SelectionError extends Error {}
function selectionFailure(error: unknown): string {
    return error instanceof SelectionError
        ? error.message
        : errorNotice(error, getString).text;
}

export interface MemoryResult {
    matched: boolean;
    status?: string;
    entry?: DictionaryEntry;
    contextMeaning?: ContextMeaning;
    model?: string;
    saved?: boolean;
    source?: string;
    translation?: string;
    page?: number;
    matchType?: "exact" | "contained";
    provider?: string;
    cached?: boolean;
    formattingIncomplete?: boolean;
}

export function normalizeSelection(text: string): string {
    return text
        .normalize("NFKC")
        .replace(/\u00ad/g, "")
        .replace(/\s+/g, " ")
        .trim();
}

function checkedResult(value: unknown, memory: boolean): MemoryResult {
    if (!value || typeof value !== "object")
        throw new SelectionError(getString("selection-error-response"));
    const result = value as MemoryResult;
    if (memory && typeof result.matched !== "boolean")
        throw new SelectionError(getString("selection-error-response"));
    if (
        (!memory || result.matched) &&
        (typeof result.translation !== "string" || !result.translation.trim())
    )
        throw new SelectionError(getString("selection-error-empty"));
    return result;
}

// Reuse a successful cache probe only for the remainder of this selection.
// Retries, manual refreshes and source changes negotiate with the server again.
type SelectionPreparation = {
    miss?: {
        serverUrl: string;
        capability: Awaited<ReturnType<SelectionRequest["post"]>>;
        context: string;
    };
};

export async function lookupSelection(
    request: SelectionRequest,
    serverUrl: string,
    documentFingerprint: string,
    text: string,
    page: number | undefined,
    targetLang: string,
    preparation?: SelectionPreparation,
): Promise<MemoryResult> {
    if (preparation?.miss?.serverUrl !== serverUrl)
        await ensureEngine(serverUrl);
    const response = await request.post(
        `${serverUrl.replace(/\/$/, "")}/translation-lookup`,
        {
            documentFingerprint,
            text,
            page,
            side: "source",
            targetLang,
        },
        10000,
    );
    if (!response.ok)
        throw new SelectionError(getString("selection-error-memory"));
    return checkedResult(response.data, true);
}

export function lookupGlossary(
    text: string,
    targetLang: string,
): string | undefined {
    const selected = normalizeSelection(text).toLowerCase();
    const language = targetLang.toLowerCase().replace(/_/g, "-");
    const entries = loadGlossaryEntries().filter(
        (entry) => normalizeSelection(entry.source).toLowerCase() === selected,
    );
    return (
        entries.find(
            (entry) =>
                entry.tgt_lng.toLowerCase().replace(/_/g, "-") === language,
        ) || entries.find((entry) => !entry.tgt_lng)
    )?.target;
}

export async function translateSelection(
    request: SelectionRequest,
    fingerprint: string,
    text: string,
    page: number | undefined,
    context: string,
    options: {
        mode?: "dictionary" | "context";
        refresh?: boolean;
        allowGenerate?: boolean;
        freeFallback?: boolean;
        onDelta?: (text: string) => void;
        onStreamStart?: () => void;
        plain?: boolean;
        preparation?: SelectionPreparation;
    } = {},
): Promise<MemoryResult> {
    let selectionProvider =
        !options.freeFallback &&
        (options.mode || getPref("selectionTranslationProvider") === "profile")
            ? "profile"
            : "bing";
    const settings = PDF2zhHelperFactory.getServerConfig(
        selectionProvider === "profile" &&
            !(options.mode === "dictionary" && options.allowGenerate === false),
        getPref("selectionApiKey")?.toString() || "",
    );
    if (
        selectionProvider === "profile" &&
        options.allowGenerate !== false &&
        !settings.apiConfig
    )
        if (options.mode)
            throw new SelectionError(getString("selection-error-model"));
        else selectionProvider = "bing";
    if (!options.mode && selectionProvider === "profile" && !settings.apiConfig)
        selectionProvider = "bing";
    const miss = options.preparation?.miss;
    const prepared = miss?.serverUrl === settings.serverUrl ? miss : undefined;
    if (!prepared) await ensureEngine(settings.serverUrl);
    const needsCodexProxy =
        selectionProvider === "profile" &&
        settings.service === "codex" &&
        options.allowGenerate !== false &&
        !!settings.apiConfig?.proxyMode &&
        settings.apiConfig.proxyMode !== "inherit";
    let stream = false;
    let capability = prepared?.capability;
    const wantsStream =
        !options.plain &&
        !options.mode &&
        options.allowGenerate !== false &&
        selectionProvider === "profile" &&
        getPref("selectionStream") !== false &&
        !!options.onDelta;
    if (
        options.mode ||
        options.refresh ||
        options.allowGenerate === false ||
        needsCodexProxy ||
        settings.service === "chatgpt" ||
        wantsStream
    ) {
        capability ??= await request.post(
            `${settings.serverUrl.replace(/\/$/, "")}/selection-capabilities`,
            {},
            10000,
        );
        if (
            settings.service === "chatgpt" &&
            (capability.data as { chatgptPlan?: boolean })?.chatgptPlan !== true
        )
            throw new SelectionError(
                getString("selection-error-chatgpt-upgrade"),
            );
        stream =
            wantsStream &&
            capability.ok &&
            (capability.data as { selectionStream?: boolean })
                ?.selectionStream === true;
        if (
            needsCodexProxy &&
            (!capability.ok ||
                (capability.data as { codexProxy?: boolean })?.codexProxy !==
                    true)
        )
            throw new SelectionError(
                getString("selection-error-codex-upgrade"),
            );
        if (
            (options.mode ||
                options.refresh ||
                options.allowGenerate === false) &&
            (!capability.ok ||
                !(capability.data as { selectionLearning?: boolean })
                    ?.selectionLearning)
        )
            throw new SelectionError(
                getString("selection-error-learning-upgrade"),
            );
    }
    if (stream) options.onStreamStart?.();
    const response = await request.post(
        `${settings.serverUrl.replace(/\/$/, "")}/translate-text${stream ? "/stream" : ""}`,
        {
            documentFingerprint: fingerprint,
            text,
            page,
            context: selectionProvider === "profile" ? context : "",
            mode: options.mode || "translate",
            cachePolicy: options.refresh ? "refresh" : "prefer",
            allowGenerate: options.allowGenerate !== false,
            selectionProvider,
            memoryPolicy: "exact",
            source: settings.sourceLang,
            target: settings.targetLang,
            // Older servers reject this service name instead of accidentally
            // falling back to an environment-configured paid model.
            ...(selectionProvider === "profile"
                ? {
                      service: settings.service,
                      ...(settings.apiConfig
                          ? { llm_api: settings.apiConfig }
                          : {}),
                  }
                : { service: "bing" }),
            glossaryEntries: loadGlossaryEntries(),
        },
        50000,
        selectionProvider === "profile" &&
            (["codex", "chatgpt"].includes(settings.service) || stream) &&
            options.allowGenerate !== false
            ? {
                  cancelUrl: `${settings.serverUrl.replace(/\/$/, "")}/cancel-text`,
              }
            : undefined,
        stream ? options.onDelta : undefined,
    );
    if (!response.ok) {
        const errors: Record<string, string> = {
            stream_unsupported: getString("selection-error-stream"),
            context_unavailable: getString("selection-error-context"),
            invalid_output: getString("selection-error-format"),
            invalid_config: getString("selection-error-config"),
            unsupported_selection_provider: getString(
                "selection-error-provider",
            ),
            provider_timeout: getString("selection-error-timeout"),
            provider_error: getString("selection-error-request"),
            empty_output: getString("selection-error-empty-provider"),
            selection_busy: getString("selection-error-busy"),
            selection_cancelled: getString("selection-error-cancelled"),
            provider_quota:
                selectionProvider === "bing"
                    ? getString("selection-error-free-quota")
                    : getString("selection-error-quota"),
            codex_not_installed: getString("selection-error-codex-missing"),
            codex_not_logged_in: getString("selection-error-codex-login"),
            codex_model_unavailable: getString("selection-error-codex-model"),
            codex_quota_exhausted: getString("selection-error-codex-quota"),
            codex_incompatible: getString("selection-error-codex-version"),
        };
        const code = (response.data as { code?: string } | null)?.code;
        errors.codex_auth_expired = getString("selection-error-codex-expired");
        errors.chatgpt_usage_limit = getString("selection-error-quota");
        errors.chatgpt_network_error = getString("notice-error-network");
        const message =
            code === "chatgpt_sign_in_required"
                ? getString("selection-error-login")
                : selectionProvider === "bing" && code === "provider_error"
                  ? getString("selection-error-bing")
                  : errors[code || ""];
        throw new SelectionError(message || getString("notice-error-unknown"));
    }
    if (
        options.allowGenerate === false &&
        (response.data as MemoryResult)?.status === "miss"
    ) {
        if (options.preparation && capability?.ok)
            options.preparation.miss = {
                serverUrl: settings.serverUrl,
                capability,
                context,
            };
        return response.data as MemoryResult;
    }
    const result = checkedResult(response.data, false);
    if (options.mode === "context" && result.contextMeaning !== undefined) {
        try {
            result.contextMeaning = checkedContextMeaning(
                result.contextMeaning,
            );
        } catch {
            throw new SelectionError(
                getString("selection-error-context-format"),
            );
        }
        result.translation = contextCopyText(result.contextMeaning);
    }
    if (
        options.mode === "dictionary" &&
        (!result.entry ||
            !Array.isArray(result.entry.senses) ||
            !result.entry.senses.length)
    )
        throw new SelectionError(getString("selection-error-entry"));
    return result;
}

type Reader = _ZoteroTypes.ReaderInstance;
const fingerprints = new WeakMap<
    Reader,
    { signature: string; value: Promise<string> }
>();
let registered = false;
let nextId = 0;
let tabObserver: string | undefined;

async function readerFingerprint(reader: Reader): Promise<string> {
    const attachment = reader.itemID && Zotero.Items.get(reader.itemID);
    const path = attachment && (await attachment.getFilePathAsync());
    if (!path) throw new SelectionError(getString("selection-error-download"));
    const stat = await IOUtils.stat(path);
    const signature = `${path}:${stat.size}:${stat.lastModified}`;
    let cached = fingerprints.get(reader);
    if (!cached || cached.signature !== signature) {
        cached = { signature, value: IOUtils.computeHexDigest(path, "sha256") };
        fingerprints.set(reader, cached);
    }
    try {
        return await cached.value;
    } catch {
        fingerprints.delete(reader);
        throw new SelectionError(getString("selection-error-fingerprint"));
    }
}

type ReaderState = {
    reader: Reader;
    doc: Document;
    id: string;
    key: string;
    version: number;
    disposed: boolean;
    dismissed: boolean;
    timer?: ReturnType<typeof setTimeout>;
    request?: SelectionRequest;
    dictionaryRequest?: ReturnType<typeof createDictionaryRequest>;
    original?: string;
    pageLabel?: string;
    sourceView?: boolean;
    clearSourceMark?: () => void;
    sourceBinding?: Promise<SourceBinding | null | undefined>;
    position?: { pageIndex: number; rects?: number[][] };
    onDelta?: (text: string) => void;
    onStreamStart?: () => void;
    onStreamEnd?: (error?: string) => void;
    learningRequests?: Set<SelectionRequest>;
    popup?: SelectionView;
    anchor?: HTMLElement;
    cleanup?: () => void;
    queryKey?: string;
    results?: Map<string, SelectionResult>;
    context?: Pick<
        SelectionLearning["context"],
        "text" | "contextMeaning" | "origin"
    >;
    contextModel?: string;
};
const states = new Map<Reader, ReaderState>();

function invalidate(state: ReaderState) {
    state.clearSourceMark?.();
    state.clearSourceMark = undefined;
    if (state.popup) stopSelectionAudio(state.popup.card);
    state.version++;
    if (state.timer !== undefined) clearTimeout(state.timer);
    state.timer = undefined;
    state.onDelta = undefined;
    state.onStreamStart = undefined;
    state.onStreamEnd = undefined;
    state.request?.abort();
    state.request = undefined;
    state.dictionaryRequest?.abort();
    state.dictionaryRequest = undefined;
    for (const request of state.learningRequests || []) request.abort();
    state.learningRequests?.clear();
}
function dismiss(state: ReaderState, force = false) {
    if (!force && (state.popup?.pinned || state.popup?.docked)) return;
    invalidate(state);
    state.dismissed = true;
    state.queryKey = undefined;
    state.results?.clear();
    state.context = undefined;
    const popup = state.popup;
    state.popup = undefined;
    popup?.close();
    state.doc.getElementById(state.id)?.remove();
}
function dispose(state: ReaderState) {
    if (state.disposed) return;
    state.disposed = true;
    try {
        dismiss(state, true);
    } finally {
        try {
            state.cleanup?.();
        } finally {
            states.delete(state.reader);
        }
    }
}
function insideCard(state: ReaderState, event: Event) {
    try {
        const card = state.popup?.card;
        if (!card) return false;
        const target = event.target as Element | null;
        // Gecko mounts an HTML select's native menu in the owning chrome document,
        // outside the Reader card. Check it before comparing cross-document nodes.
        if (target?.closest?.("#ContentSelectDropdown")) {
            const source = card.querySelector("select.st-source");
            if (source && card.ownerDocument.activeElement === source)
                return true;
        }
        return card.contains(target);
    } catch {
        return false;
    }
}
function clearOrphans(doc: Document) {
    for (const node of Array.from(
        doc.querySelectorAll(".pdf2zh-selection-card"),
    ))
        node?.parentNode?.removeChild(node);
}
function getState(reader: Reader, doc: Document) {
    const previous = states.get(reader);
    if (previous?.doc === doc) return previous;
    if (previous) dispose(previous);
    clearOrphans(doc);
    const state: ReaderState = {
        reader,
        doc,
        id: `pdf2zh-selection-card-${++nextId}`,
        key: "",
        version: 0,
        disposed: false,
        dismissed: false,
    };
    states.set(reader, state);
    let owner: Document | undefined;
    try {
        owner = (reader._window || Zotero.getMainWindow())?.document;
    } catch {
        /* Reader may be the only window. */
    }
    state.cleanup = watchSelectionDocuments(
        doc,
        owner,
        {
            input(event) {
                if (insideCard(state, event)) return;
                // A physical interaction starts a fresh selection session, even if
                // the next selection has the same text and coordinates.
                if (state.clearSourceMark || state.sourceView)
                    invalidate(state);
                dismiss(state);
                state.key = "";
                state.dismissed = false;
            },
            dismiss(event) {
                if (!insideCard(state, event)) dismiss(state);
            },
            escape() {
                if (state.sourceView || !state.popup?.docked)
                    dismiss(state, true);
            },
            dispose() {
                dispose(state);
            },
        },
        () => recordDiagnostic("selection_listener_degraded"),
    );
    return state;
}
function memoryResult(memory: MemoryResult): SelectionResult {
    return {
        kind: memory.matchType === "exact" ? "translation" : "paragraph",
        text: memory.translation!,
        origin: "已有全文译文",
        incomplete: memory.formattingIncomplete,
    };
}
function isShortSelection(text: string) {
    return (
        normalizeSelection(text).split(" ").length <= 3 && text.length <= 100
    );
}

/** Only a single English token opens the dictionary automatically. */
export function selectionRoute(text: string, from: string, to: string) {
    const normalized = normalizeSelection(text);
    const dictionary =
        /^en(?:-|$)/i.test(from) &&
        /^(zh|zh-cn|zh-hans)$/i.test(to.replace(/_/g, "-")) &&
        normalized.length <= 100 &&
        /^[a-z]+(?:['’-][a-z]+)*(?: [a-z]+(?:['’-][a-z]+)*){0,2}$/i.test(
            normalized,
        );
    return {
        dictionary,
        action:
            dictionary && !normalized.includes(" ")
                ? ("lookup" as const)
                : ("translate" as const),
    };
}

function createLearning(
    state: ReaderState,
    current: () => boolean,
    text: string,
    page: number | undefined,
) {
    let refreshMode: "dictionary" | "translate" = "translate";
    let modelAvailable = false;
    let modelError: string | undefined;
    try {
        modelAvailable = Boolean(
            PDF2zhHelperFactory.getServerConfig(
                true,
                getPref("selectionApiKey")?.toString() || "",
            ).apiConfig,
        );
    } catch (error) {
        modelError = errorNotice(error, getString).text;
    }
    let personal: MemoryResult | undefined;
    let contextValue = state.context?.text || "";
    let automaticDone = false;
    let initializing = true;
    const preparation: SelectionPreparation = {};
    let freeFallback = !modelAvailable && !modelError;
    const popup = state.popup!;
    const view: SelectionLearning = {
        refreshLabel: "重新翻译",
        onRefresh: () => {
            if (!view.refreshHidden) void run(refreshMode, true);
        },
        busy: true,
        context: {
            title: "当前语境含义",
            actionLabel: modelAvailable
                ? contextValue
                    ? "重翻语境"
                    : "结合上下文解释"
                : undefined,
            error: modelAvailable
                ? undefined
                : modelError || getString("selection-error-model"),
            onAction: () => void run("context", Boolean(contextValue)),
            ...state.context,
        },
    };
    const render = () => {
        if (current()) popup.setLearning(view);
    };
    render();
    const call = async (
        mode: "dictionary" | "context" | "translate",
        refresh: boolean,
        allowGenerate = true,
    ) => {
        const request = createSelectionRequest();
        (state.learningRequests ||= new Set()).add(request);
        try {
            const fingerprint =
                mode === "dictionary"
                    ? ""
                    : await readerFingerprint(state.reader);
            if (!current()) return undefined;
            const context =
                mode === "dictionary"
                    ? ""
                    : mode === "context" ||
                        (!freeFallback &&
                            getPref("selectionTranslationProvider") ===
                                "profile")
                      ? await getSelectionContext(state.reader, page, text)
                      : "";
            if (!current()) return undefined;
            if (
                mode === "context" &&
                (!context.trim() ||
                    normalizeSelection(context) === normalizeSelection(text) ||
                    (text !== state.original &&
                        !normalizeSelection(context)
                            .toLowerCase()
                            .includes(normalizeSelection(text).toLowerCase())))
            )
                throw new SelectionError(getString("selection-error-context"));
            return await translateSelection(
                request,
                fingerprint,
                text,
                page,
                context,
                {
                    ...(mode !== "translate" ? { mode } : {}),
                    refresh,
                    allowGenerate,
                    preparation: initializing ? preparation : undefined,
                    freeFallback: mode === "translate" && freeFallback,
                    onDelta: mode === "translate" ? state.onDelta : undefined,
                    onStreamStart:
                        mode === "translate" ? state.onStreamStart : undefined,
                },
            );
        } finally {
            state.learningRequests?.delete(request);
        }
    };
    function showPersonal(result: MemoryResult) {
        personal = result;
        const entry = result.entry!;
        const origin = `AI 补充 · ${result.model || "模型"}${result.cached ? " · 本地词典" : ""}`;
        const notice =
            result.saved === false ? "本次释义未能保存到本地。" : undefined;
        refreshMode = "dictionary";
        view.refreshHidden = !modelAvailable;
        view.refreshLabel = "重新生成";
        popup.render({
            kind: "dictionary",
            ...entry,
            aiGenerated: true,
            text: [
                ...entry.senses.map((sense) =>
                    [sense.pos, sense.chinese].filter(Boolean).join(" "),
                ),
                entry.usage,
            ]
                .filter(Boolean)
                .join("\n"),
            origin,
            notice,
        });
    }

    async function run(
        mode: "dictionary" | "context" | "translate",
        refresh: boolean,
    ) {
        if (
            !current() ||
            initializing ||
            view.busy ||
            view.context.busy ||
            (mode === "context" && !modelAvailable)
        )
            return;
        if (mode === "context") {
            view.context.busy = true;
            view.context.error = undefined;
        } else {
            view.busy = true;
            view.error = undefined;
        }
        render();
        try {
            const result = await call(mode, refresh);
            if (!current() || !result) return;
            if (mode === "dictionary") {
                showPersonal(result);
                view.refreshLabel = "重新生成";
            } else if (mode === "context") {
                contextValue = result.translation!;
                Object.assign(view.context, {
                    text: contextValue,
                    contextMeaning: result.contextMeaning,
                    actionLabel: "重翻语境",
                    origin: `${result.model || "模型"}${result.cached ? " · 本地缓存" : ""}`,
                    error:
                        result.saved === false
                            ? getString("selection-error-context-save")
                            : undefined,
                });
            } else
                popup.render({
                    kind: "translation",
                    text: result.translation!,
                    origin:
                        result.provider === "bing"
                            ? "必应 · 在线翻译"
                            : `${result.model || "模型"} · AI 译文`,
                    notice:
                        result.saved === false
                            ? getString("selection-error-translation-save")
                            : undefined,
                });
        } catch (error) {
            if (!current()) return;
            const message = selectionFailure(error);
            if (mode === "translate") state.onStreamEnd?.(message);
            if (mode === "context") view.context.error = message;
            else {
                view.error = message;
                view.refreshLabel = "重试";
            }
        } finally {
            if (current() && mode === "translate") state.onStreamEnd?.();
            view.busy = false;
            view.context.busy = false;
            render();
        }
    }
    return {
        preparation,
        restorePersonal() {
            refreshMode = "dictionary";
            view.refreshHidden = !modelAvailable;
            view.refreshLabel = "重新生成";
        },
        refreshDictionary(action: () => void) {
            view.refreshHidden = false;
            view.refreshLabel = "刷新词典";
            view.onRefresh = () => {
                if (!view.busy && !initializing) action();
            };
        },
        disableContext() {
            view.context.actionLabel = undefined;
            view.context.error = getString("selection-error-context-edited");
            render();
        },
        get freeFallback() {
            return freeFallback;
        },
        failed(retry: () => void) {
            view.refreshLabel = "重试";
            view.refreshHidden = false;
            view.onRefresh = () => {
                if (!view.busy && !initializing) retry();
            };
        },
        ready() {
            initializing = false;
            preparation.miss = undefined;
            view.busy = false;
            render();
        },
        async cachedTranslation() {
            try {
                const result = await call("translate", false, false);
                if (!current()) return true;
                if (result?.status !== "miss" && result?.translation) {
                    popup.render({
                        kind: "translation",
                        text: result.translation,
                        origin: `${result.provider === "bing" ? "必应" : `${result.model || "模型"} · AI 译文`} · 本地缓存`,
                        notice:
                            result.saved === false
                                ? getString("selection-error-translation-save")
                                : undefined,
                    });
                    return true;
                }
            } catch {
                /* Legacy translation remains available on older servers. */
            }
            return false;
        },
        async dictionary(found: boolean) {
            if (found) {
                view.refreshHidden = true;
                render();
                return true;
            }
            if (automaticDone) return Boolean(personal);
            automaticDone = true;
            let generating = false;
            view.busy = true;
            render();
            try {
                let result = await call("dictionary", false, false);
                if (!current()) return true;
                if (
                    result?.status === "miss" &&
                    !found &&
                    getPref("selectionAutoDictionary") !== false
                ) {
                    if (modelError) throw new SelectionError(modelError);
                    if (modelAvailable) {
                        refreshMode = "dictionary";
                        view.refreshLabel = "重新生成";
                        generating = true;
                        result = await call("dictionary", false);
                    } else {
                        freeFallback = true;
                    }
                }
                if (result?.entry && current()) {
                    showPersonal(result);
                    view.refreshLabel = "重新生成";
                    return true;
                }
            } catch (error) {
                if (current()) view.error = selectionFailure(error);
                if (generating && current()) {
                    view.refreshLabel = "重试";
                    popup.render({
                        kind: "error",
                        text: getString("selection-error-generation"),
                    });
                    return true;
                }
            } finally {
                view.busy = false;
                render();
            }
            return false;
        },
    };
}

function bindingFor(state: ReaderState) {
    if (!state.sourceBinding) {
        const item =
            state.reader.itemID && Zotero.Items.get(state.reader.itemID);
        state.sourceBinding = (
            item ? readSourceBinding(item) : Promise.resolve(undefined)
        ).catch((error) => {
            state.sourceBinding = undefined;
            throw error;
        });
    }
    return state.sourceBinding;
}

async function showSelection(
    state: ReaderState,
    version: number,
    anchor: HTMLElement,
    text: string,
    page: number | undefined,
    refresh = false,
    plain = false,
    requestedAction?: "lookup" | "translate",
    interrupted?: SelectionResult,
) {
    const current = () =>
        registered &&
        !state.disposed &&
        !state.dismissed &&
        state.version === version;
    if (!current()) return;
    function present(kind: SelectionAction, preservePosition = false) {
        if (state.popup && state.sourceView !== (kind === "source")) {
            const previous = state.popup;
            state.popup = undefined;
            previous.close();
        }
        state.sourceView = kind === "source";
        if (state.popup?.alive)
            state.popup.updateSelection(text, kind, anchor, preservePosition);
        else {
            const view = createSelectionView(
                state.reader,
                state.doc,
                anchor,
                text,
                kind,
                () => {
                    if (state.popup !== view) return;
                    state.popup = undefined;
                    state.dismissed = true;
                    invalidate(state);
                },
                state.id,
                (part) => recordDiagnostic(`selection_popup_${part}_degraded`),
            );
            state.popup = view;
        }
        return state.popup!;
    }
    let stage = "popup";
    let learning: ReturnType<typeof createLearning> | undefined;
    let paragraphReference: { text: string; incomplete?: boolean } | undefined;
    let partial = "";
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    let controls: SelectionControls | undefined;
    const previousResult = refresh ? state.popup?.result : undefined;
    let chosenMeaning: string | undefined;
    try {
        stage = "source_lookup";
        const binding = await bindingFor(state);
        if (!current()) return;
        const outputChanged = binding
            ? (await readerFingerprint(state.reader)) !== binding.map.outputHash
            : false;
        if (!current()) return;
        if (
            binding !== undefined &&
            (outputChanged ||
                !binding ||
                !isOriginalSide(binding.map, state.position))
        ) {
            const view = present("source");
            view.loading(getString("source-lookup-loading"));
            const sourceResult: SelectionResult = {
                kind: "source",
                text: getString("source-lookup-legacy"),
                candidates: [],
            };
            if (binding) {
                if (outputChanged) {
                    sourceResult.text = getString(
                        "source-lookup-output-changed",
                    );
                } else {
                    const match = matchSourceParagraphs(
                        binding.map,
                        page,
                        text,
                    );
                    const pairs = match.page
                        ? binding.map.paragraphs[match.page] || []
                        : [];
                    const position = state.position;
                    const edge =
                        position && binding.map.split?.[position.pageIndex];
                    let pair: [string, string] | undefined;
                    const chars =
                        position && match.page
                            ? await pageGlyphs(state.reader, position.pageIndex)
                            : [];
                    if (!current()) return;
                    if (
                        position &&
                        (match.uncertain || !match.candidates.length)
                    ) {
                        const hits = selectedParagraphs(
                            chars,
                            position,
                            pairs,
                            edge || 0,
                        );
                        if (hits.length === 1) {
                            pair = hits[0];
                            match.candidates = [pair[0]];
                            match.uncertain = false;
                        }
                    }
                    if (
                        !pair &&
                        match.candidates.length === 1 &&
                        !match.uncertain
                    ) {
                        const rows = pairs.filter(
                            ([source]) => source === match.candidates[0],
                        );
                        if (rows.length === 1) pair = rows[0];
                    }
                    const sentence =
                        pair &&
                        sourceSentences(pair[0], pair[1], text, (sentences) => {
                            if (!position) return;
                            const hits = selectedParagraphs(
                                chars,
                                position,
                                sentences.map((s) => [s, s]),
                                edge || 0,
                            );
                            return hits.length === 1 ? hits[0][1] : undefined;
                        });
                    if (sentence && edge && position) {
                        const mark = paragraphPosition(
                            chars,
                            position.pageIndex,
                            sentence,
                            edge,
                        );
                        if (mark) {
                            try {
                                state.clearSourceMark = markParagraph(
                                    state.reader,
                                    mark,
                                );
                            } catch {
                                /* Keep the text preview if the reader layer is unavailable. */
                            }
                            sourceResult.marked = Boolean(
                                state.clearSourceMark,
                            );
                        }
                    }
                    sourceResult.text = !match.candidates.length
                        ? getString("source-lookup-no-match")
                        : match.uncertain
                          ? getString("source-lookup-candidates")
                          : !sentence
                            ? getString("source-lookup-paragraph-only")
                            : "";
                    sourceResult.candidates = sentence
                        ? [sentence]
                        : match.candidates;
                    if (match.page) {
                        const pageNumber = match.page;
                        const item = Zotero.Items.get(state.reader.itemID!);
                        if (!item)
                            throw new Error(getString("source-lookup-missing"));
                        sourceResult.page = pageNumber;
                        const src =
                            match.candidates.length === 1 && !match.uncertain
                                ? sourceResult.candidates[0]
                                : undefined;
                        sourceResult.locate = Boolean(src);
                        sourceResult.openPage = () =>
                            openSourcePage(
                                item.libraryID,
                                binding,
                                pageNumber,
                                src,
                                state.reader,
                            );
                    }
                }
            }
            view.render(sourceResult);
            return;
        }
        stage = "popup";
        const settings = PDF2zhHelperFactory.getServerConfig(false);
        const route = selectionRoute(
            text,
            settings.sourceLang,
            settings.targetLang,
        );
        const kind =
            requestedAction === "lookup" && route.dictionary
                ? "lookup"
                : requestedAction === "translate"
                  ? "translate"
                  : route.action;
        const queryKey = JSON.stringify([state.key, text]);
        const sameSelection = state.queryKey === queryKey;
        if (!sameSelection) {
            state.queryKey = queryKey;
            state.results = new Map();
            state.context = undefined;
        }
        const modelKey = String(getPref("selectionApiKey") || "");
        if (state.contextModel !== modelKey) state.context = undefined;
        const resultKey = JSON.stringify([
            kind,
            settings.sourceLang,
            settings.targetLang,
            ...(kind === "lookup"
                ? [
                      getPref("selectionDictionary"),
                      getPref("selectionDictionaryFallback"),
                      getPref("selectionAutoDictionary"),
                  ]
                : [getPref("selectionTranslationProvider")]),
            modelKey,
        ]);
        const cached =
            interrupted ||
            (refresh ? undefined : state.results?.get(resultKey));
        const remember = () => {
            const result = state.popup?.result;
            if (
                result &&
                result.kind !== "error" &&
                result.kind !== "missing" &&
                !("incomplete" in result && result.incomplete) &&
                !controls?.streaming
            )
                state.results?.set(resultKey, result);
            const context = state.popup?.learning?.context;
            if (context?.text || context?.contextMeaning) {
                state.context = {
                    text: context.text,
                    contextMeaning: context.contextMeaning,
                    origin: context.origin,
                };
                state.contextModel = modelKey;
            }
        };
        const ownerView = (state.popup = present(kind, sameSelection));
        if (previousResult) ownerView.render(previousResult);
        else ownerView.loading("正在查询…");
        // A pinned card can outlive a cancelled request on tab switch. Only
        // the controls still attached to that card may start a new request.
        const canRestart = () =>
            !state.disposed &&
            !state.dismissed &&
            state.popup === ownerView &&
            ownerView.controls === controls;
        const restart = (
            query = text,
            bypassCache = false,
            normal = false,
            mode: "lookup" | "translate" | undefined = kind,
        ) => {
            if (!canRestart()) return;
            remember();
            invalidate(state);
            void showSelection(
                state,
                state.version,
                anchor,
                query,
                page,
                bypassCache,
                normal,
                mode,
            );
        };
        let models: { value: string; label: string }[] = [];
        try {
            models = loadProfiles().map((p) => ({
                value: p.key,
                label: profileLabel(p),
            }));
        } catch {
            /* A broken model profile must not prevent dictionary lookup. */
        }
        controls = {
            dictionaryAvailable: route.dictionary,
            onMode: (mode) => restart(text, false, false, mode),
            original: state.original || text,
            dictionary: String(getPref("selectionDictionary") || "ecdict"),
            translation:
                getPref("selectionTranslationProvider") === "profile"
                    ? String(getPref("selectionApiKey") || "profile")
                    : "bing",
            models: [
                { value: "bing", label: getString("selection-provider-bing") },
                {
                    value: "profile",
                    label: getString("selection-model-follow"),
                },
                ...models,
            ],
            onDictionary(source) {
                if (!canRestart()) return;
                setPref("selectionDictionary", source);
                restart();
            },
            onTranslation(source) {
                if (!canRestart()) return;
                setPref(
                    "selectionTranslationProvider",
                    source === "bing" ? "bing" : "profile",
                );
                if (source !== "bing")
                    setPref(
                        "selectionApiKey",
                        source === "profile" ? "" : source,
                    );
                restart();
            },
            onSubmit(query) {
                if (query.trim()) {
                    const next = selectionRoute(
                        query.trim(),
                        settings.sourceLang,
                        settings.targetLang,
                    );
                    restart(query.trim(), false, false, next.action);
                }
            },
            onMeaning(meaning) {
                chosenMeaning = meaning;
            },
            onStop() {
                if (!current()) return;
                remember();
                invalidate(state);
                // Rebind controls to the new request version without generating
                // again. Late chunks retain the invalidated version above.
                void showSelection(
                    state,
                    state.version,
                    anchor,
                    text,
                    page,
                    false,
                    false,
                    kind,
                    {
                        kind: "translation",
                        text: partial || "生成已停止。",
                        origin: "AI 译文 · 未完成",
                        incomplete: true,
                        interrupted: true,
                    },
                );
            },
        };
        const position = state.position;
        if (
            position &&
            Number.isSafeInteger(position.pageIndex) &&
            position.pageIndex >= 0
        ) {
            const original = state.original || text;
            const pageLabel = state.pageLabel;
            const noteControls = controls;
            noteControls.onAddToNote = async (translation) => {
                const result = ownerView.result;
                if (
                    !current() ||
                    state.popup !== ownerView ||
                    noteControls.noteBusy ||
                    noteControls.streaming ||
                    result?.kind !== "translation" ||
                    result.interrupted ||
                    result.text !== translation ||
                    !translation.trim() ||
                    noteControls.savedTranslation === translation
                )
                    return;
                noteControls.noteBusy = true;
                ownerView.setControls(noteControls);
                try {
                    await saveSelectionNote(state.reader, {
                        original,
                        query: text,
                        translation,
                        position,
                        pageLabel,
                    });
                    noteControls.savedTranslation = translation;
                } catch {
                    recordDiagnostic("selection_note_failed");
                    if (current())
                        ownerView.showNotice(
                            getString("selection-note-failed"),
                            true,
                        );
                } finally {
                    noteControls.noteBusy = false;
                    if (current()) ownerView.setControls(noteControls);
                }
            };
        }
        const favoriteAction = async (update = false) => {
            const popup = state.popup!;
            const result = popup.result;
            if (
                !current() ||
                !result ||
                result.kind === "error" ||
                result.kind === "missing" ||
                !isShortSelection(text)
            )
                return;
            const attachment =
                state.reader.itemID && Zotero.Items.get(state.reader.itemID);
            if (!attachment) return;
            const parent = attachment.parentItem;
            const position = state.position;
            const original = state.original || text;
            const now = new Date().toISOString();
            const settings = PDF2zhHelperFactory.getServerConfig(false);
            const favorite: SelectionFavorite = {
                version: 1,
                id: Zotero.getMainWindow().crypto.randomUUID(),
                word: text,
                headword:
                    result.kind === "dictionary" ? result.headword : undefined,
                sourceLang: settings.sourceLang,
                targetLang: settings.targetLang,
                meaning:
                    chosenMeaning ||
                    (result.kind === "dictionary"
                        ? result.senses?.[0]?.chinese
                        : undefined) ||
                    result.text,
                source: "origin" in result ? result.origin : "",
                contextMeaning:
                    popup.learning?.context.contextMeaning?.meaning ||
                    popup.learning?.context.text,
                original,
                query: text,
                title: String((parent || attachment).getField("title")),
                parentKey: parent ? parent.key : undefined,
                attachmentKey: attachment.key,
                library: favoriteLibrary(attachment.libraryID),
                pageIndex: position?.pageIndex ?? Math.max(0, (page || 1) - 1),
                pageLabel: String(page || 1),
                rects: position?.rects,
                createdAt: now,
                updatedAt: now,
                result,
            };
            try {
                favorite.sentence = await getSelectionContext(
                    state.reader,
                    page,
                    original,
                );
                try {
                    const view = state.reader._internalReader
                        ?._primaryView as unknown as {
                        _iframeWindow?: {
                            PDFViewerApplication?: {
                                pdfDocument?: {
                                    getPageLabels(): Promise<string[] | null>;
                                };
                            };
                        };
                    };
                    const labels =
                        await view?._iframeWindow?.PDFViewerApplication?.pdfDocument?.getPageLabels();
                    favorite.pageLabel =
                        labels?.[favorite.pageIndex] || favorite.pageLabel;
                } catch {
                    /* Physical page index remains available if page labels cannot be read. */
                }
                try {
                    favorite.fingerprint = await readerFingerprint(
                        state.reader,
                    );
                } catch {
                    /* A snapshot can still retain the stable attachment key. */
                }
                await saveFavorite(favorite, update);
                if (current()) {
                    controls!.favorite = true;
                    popup.setControls(controls!);
                    popup.showNotice(
                        getString(
                            update
                                ? "selection-favorite-updated"
                                : "selection-favorite-saved",
                        ),
                    );
                }
            } catch (error) {
                if (current())
                    popup.showNotice(
                        getString("selection-favorite-failed"),
                        true,
                    );
            }
        };
        const currentFavoriteId = async () => {
            const attachment =
                state.reader.itemID && Zotero.Items.get(state.reader.itemID);
            if (!attachment) return undefined;
            return findFavoriteId({
                library: favoriteLibrary(attachment.libraryID),
                attachmentKey: attachment.key,
                pageIndex:
                    state.position?.pageIndex ?? Math.max(0, (page || 1) - 1),
                rects: state.position?.rects,
                word: text,
            });
        };
        let favoriteChanged = false;
        const toggleFavorite = async (update = false) => {
            if (!current() || controls!.favoriteBusy) return;
            favoriteChanged = true;
            controls!.favoriteBusy = true;
            state.popup!.setControls(controls!);
            try {
                const existing = await currentFavoriteId();
                if (!current()) return;
                if (existing !== undefined && !update) {
                    await deleteFavorite(existing);
                    if (current()) {
                        controls!.favorite = false;
                        state.popup!.showNotice(
                            getString("selection-favorite-removed"),
                        );
                    }
                } else await favoriteAction(update);
            } catch (error) {
                if (current())
                    state.popup!.showNotice(
                        getString("selection-favorite-failed"),
                        true,
                    );
            } finally {
                controls!.favoriteBusy = false;
                if (current()) state.popup!.setControls(controls!);
            }
        };
        if (route.dictionary) {
            controls.onFavorite = () => void toggleFavorite();
            controls.onUpdateFavorite = () => void toggleFavorite(true);
            void currentFavoriteId()
                .then((id) => {
                    if (!current() || favoriteChanged) return;
                    controls!.favorite = id !== undefined;
                    state.popup!.setControls(controls!);
                })
                .catch(() => {});
        }
        controls.onShowFavorites = () =>
            void openFavoritesPane(state.reader).catch(() =>
                state.popup?.showNotice(
                    getString("selection-favorite-failed"),
                    true,
                ),
            );
        controls.onReloginChatGPT = () =>
            addon.hooks.onDialogEvents("reloginChatGPT");
        state.popup.setControls(controls);
        state.onDelta = (delta) => {
            if (!current()) return;
            partial += delta;
            if (!controls!.streaming) {
                controls!.streaming = true;
                state.popup!.setControls(controls!);
            }
            if (flushTimer === undefined)
                flushTimer = setTimeout(() => {
                    flushTimer = undefined;
                    if (current())
                        state.popup!.stream(partial, "AI 译文 · 正在生成");
                }, 50);
        };
        state.onStreamStart = () => {
            if (!current()) return;
            partial = "";
            controls!.streaming = true;
            state.popup!.setControls(controls!);
        };
        state.onStreamEnd = (error) => {
            if (!current()) return;
            if (flushTimer !== undefined) {
                clearTimeout(flushTimer);
                flushTimer = undefined;
            }
            controls!.streaming = false;
            if (error === getString("selection-error-stream"))
                controls!.onPlainRetry = () => restart(text, true, true);
            state.popup!.setControls(controls!);
            if (error && partial)
                state.popup!.render({
                    kind: "translation",
                    text: partial,
                    origin: "AI 译文 · 未完成",
                    notice: error,
                    incomplete: true,
                    interrupted: true,
                });
        };
        if (text.length > 20000)
            throw new SelectionError(getString("selection-error-length"));
        learning = createLearning(state, current, text, page);
        if (text !== state.original) {
            const context = await getSelectionContext(
                state.reader,
                page,
                state.original || text,
            );
            if (!current()) return;
            if (
                !normalizeSelection(context)
                    .toLowerCase()
                    .includes(normalizeSelection(text).toLowerCase())
            )
                learning.disableContext();
        }
        if (cached) {
            state.popup.render(cached);
            if (interrupted) learning.failed(() => restart(text, true));
            else if (cached.kind === "dictionary" && cached.aiGenerated)
                learning.restorePersonal();
            else if (kind === "lookup")
                learning.refreshDictionary(() => restart(text, true));
            return;
        }
        stage = "dictionary";
        const glossary = lookupGlossary(text, settings.targetLang);
        const dictionaryEligible = kind === "lookup" && route.dictionary;
        if (dictionaryEligible) {
            state.dictionaryRequest = createDictionaryRequest();
            const lookup = await state.dictionaryRequest.lookup(
                text,
                settings.sourceLang,
                settings.targetLang,
                refresh,
            );
            if (!current()) return;
            if (lookup.status === "error") {
                controls.offlineFallback = true;
                state.popup.setControls(controls);
                throw new SelectionError(
                    getString(
                        lookup.source === "ecdict" ||
                            lookup.source === "collins"
                            ? "selection-error-offline"
                            : "selection-error-online",
                    ),
                );
            }
            if (lookup.status === "hit") {
                const definition = lookup.entry;
                state.popup!.render({
                    kind: "dictionary",
                    ...definition,
                    origin:
                        definition.origin +
                        (lookup.cached ? " · 在线缓存" : ""),
                    notice: [
                        definition.notice,
                        glossary ? `手工术语表：${glossary}` : "",
                    ]
                        .filter(Boolean)
                        .join("\n"),
                });
                await learning.dictionary(true);
                learning.refreshDictionary(() => restart(text, true));
                return;
            }
            // An aborted enrichment may still resolve as a miss after the
            // same card has been reused for a different word.
            if ((await learning.dictionary(false)) || !current()) return;
            state.popup.render({
                kind: "missing",
                text: getString("selection-dictionary-miss"),
            });
            learning.refreshDictionary(() => restart(text, true));
            return;
        }
        if (!current()) return;
        if (await learning.cachedTranslation()) return;
        if (!current()) return;
        stage = "memory";
        let fingerprint: string;
        let memory: MemoryResult;
        try {
            fingerprint = await readerFingerprint(state.reader);
            if (!current()) return;
            state.request = createSelectionRequest();
            memory = await lookupSelection(
                state.request,
                settings.serverUrl,
                fingerprint,
                text,
                page,
                settings.targetLang,
                learning.preparation,
            );
        } catch {
            if (!current()) return;
            recordDiagnostic("selection_memory_failed");
            if (glossary)
                state.popup!.render({
                    kind: "translation",
                    text: glossary,
                    origin: "本地术语表",
                });
            else
                throw new SelectionError(
                    getString("selection-error-memory-pdf"),
                );
            return;
        }
        if (!current()) return;
        if (memory.matched && memory.matchType === "exact") {
            state.popup!.render(memoryResult(memory));
            return;
        }
        if (memory.matched)
            paragraphReference = {
                text: memory.translation!,
                incomplete: memory.formattingIncomplete,
            };
        if (glossary) {
            state.popup!.render({
                kind: "translation",
                text: glossary,
                origin: "本地术语表",
                reference: paragraphReference,
            });
            return;
        }
        stage = "context";
        const context =
            !learning.freeFallback &&
            getPref("selectionTranslationProvider") === "profile"
                ? (learning.preparation.miss?.context ??
                  (await getSelectionContext(state.reader, page, text)))
                : "";
        if (!current()) return;
        stage = "translate";
        if (!previousResult) state.popup!.loading("正在翻译…");
        const generated = await translateSelection(
            state.request!,
            fingerprint,
            text,
            page,
            context,
            {
                freeFallback: learning.freeFallback,
                preparation: learning.preparation,
                refresh,
                plain,
                onDelta: state.onDelta,
                onStreamStart: state.onStreamStart,
            },
        );
        if (!current()) return;
        // Older local services may still return contained memory. Never present
        // it as an exact selection translation or retry another provider.
        if (
            generated.provider === "translation-memory" &&
            generated.matchType !== "exact"
        )
            throw new SelectionError(getString("selection-error-paragraph"));
        state.popup!.render(
            generated.provider === "translation-memory"
                ? memoryResult(generated)
                : {
                      kind: "translation",
                      text: generated.translation!,
                      reference: paragraphReference,
                      notice:
                          generated.saved === false
                              ? getString("selection-error-translation-save")
                              : undefined,
                      origin:
                          generated.provider === "glossary"
                              ? "本地术语表"
                              : (generated.provider === "bing"
                                    ? "必应 · 在线翻译"
                                    : `${generated.model || "模型"} · AI 译文`) +
                                (generated.cached ? " · 本地缓存" : ""),
                  },
        );
    } catch (error) {
        if (!current()) return;
        recordDiagnostic(`selection_${stage}_failed`);
        const message =
            stage === "source_lookup"
                ? getString("source-lookup-failed")
                : stage === "popup"
                  ? getString("selection-error-popup")
                  : selectionFailure(error);
        function retry(asPlain = plain) {
            if (!current()) return;
            invalidate(state);
            void showSelection(
                state,
                state.version,
                anchor,
                text,
                page,
                true,
                asPlain,
                requestedAction,
            );
        }
        learning?.failed(() => retry());
        if (message === getString("selection-error-stream") && controls)
            controls.onPlainRetry = () => retry(true);
        try {
            if (!state.popup?.alive) throw new SelectionError();
            state.popup.render(
                partial
                    ? {
                          kind: "translation",
                          text: partial,
                          origin: "AI 译文 · 未完成",
                          incomplete: true,
                          interrupted: true,
                          notice: message,
                      }
                    : previousResult
                      ? { ...previousResult, notice: message }
                      : {
                            kind: "error",
                            text: message,
                            reference: paragraphReference,
                        },
            );
        } catch {
            // Never mutate the native annotation tools when richer rendering fails.
            dismiss(state, true);
            state.doc.getElementById(state.id)?.remove();
            const fallback = selectionElement(state.doc, "div");
            fallback.id = state.id;
            fallback.className = "pdf2zh-selection-card";
            fallback.style.cssText =
                "position:fixed;z-index:2147483646;left:16px;top:16px;max-width:280px;padding:12px;background:Canvas;color:CanvasText;";
            fallback.textContent = message;
            const close = selectionElement(state.doc, "button");
            close.type = "button";
            close.textContent = "关闭";
            close.addEventListener("click", () => dismiss(state, true));
            fallback.append(close);
            state.doc.body.append(fallback);
        }
    } finally {
        if (flushTimer !== undefined) {
            clearTimeout(flushTimer);
            flushTimer = undefined;
        }
        if (current()) {
            if (controls) {
                controls.streaming = false;
                state.popup?.setControls(controls);
            }
            learning?.ready();
        }
    }
}

const onSelection: _ZoteroTypes.Reader.EventHandler<
    "renderTextSelectionPopup"
> = (event) => {
    const { reader, doc, params, append } = event;
    if (!registered || reader.type !== "pdf") return;
    try {
        const state = getState(reader, doc);
        const text = params.annotation?.text?.trim() || "";
        // Scrolling can remove the native popup without invalidating the result.
        if (!text) return;
        const key = JSON.stringify([
            normalizeSelection(text),
            params.annotation.position,
        ]);
        if (getPref("selectionTrigger") === "click") {
            if (key !== state.key) {
                invalidate(state);
                state.key = key;
                state.original = text;
                state.position = params.annotation.position;
                state.pageLabel = params.annotation.pageLabel;
                state.dismissed = false;
            }
            const button = selectionElement(doc, "button");
            button.type = "button";
            button.textContent = "翻译";
            button.setAttribute("aria-label", "翻译选中文字");
            void bindingFor(state)
                .then((binding) => {
                    if (
                        binding !== undefined &&
                        !(
                            binding &&
                            isOriginalSide(
                                binding.map,
                                params.annotation.position,
                            )
                        )
                    ) {
                        button.textContent = getString("source-lookup-title");
                        button.setAttribute("aria-label", button.textContent);
                    }
                })
                .catch(() =>
                    recordDiagnostic("selection_source_lookup_failed"),
                );
            button.addEventListener("click", (event) => {
                event.stopPropagation();
                invalidate(state);
                state.dismissed = false;
                void showSelection(
                    state,
                    state.version,
                    (button.closest(".selection-popup") as HTMLElement) ||
                        button,
                    text,
                    params.annotation.position?.pageIndex + 1,
                );
            });
            append(button);
            return;
        }
        // Native popups may rerender without a new selection. In particular,
        // do not reopen a manually dismissed card for those events.
        const anchor = selectionElement(doc, "span");
        anchor.style.cssText =
            "display:inline-block;width:1px;height:1px;pointer-events:none;";
        anchor.setAttribute("aria-hidden", "true");
        append(anchor);
        // append() creates .custom-sections > .section in Zotero. Remove our
        // whole wrapper, including its border/padding, while retaining the
        // native popup as a layout anchor and leaving other plugins untouched.
        const nativePopup = anchor.closest?.(
            ".selection-popup",
        ) as HTMLElement | null;
        const section = anchor.parentElement;
        if (
            section?.matches(".section") &&
            section.parentElement?.matches(".custom-sections") &&
            section.childNodes.length === 1
        )
            section.remove();
        else anchor.remove();
        state.anchor = nativePopup || anchor;
        if (key === state.key) return;
        invalidate(state);
        state.key = key;
        state.original = text;
        state.position = params.annotation.position;
        state.pageLabel = params.annotation.pageLabel;
        state.dismissed = false;
        const version = state.version;
        const pageIndex = params.annotation.position?.pageIndex;
        const page =
            Number.isInteger(pageIndex) && pageIndex >= 0
                ? pageIndex + 1
                : undefined;
        state.timer = setTimeout(() => {
            state.timer = undefined;
            void showSelection(
                state,
                version,
                state.anchor || anchor,
                text,
                page,
            );
        }, 400);
    } catch {
        recordDiagnostic("selection_capture_failed");
    }
};

export function registerSelectionTranslation(): void {
    if (registered || typeof Zotero.Reader.registerEventListener !== "function")
        return;
    Zotero.Reader.registerEventListener(
        "renderTextSelectionPopup",
        onSelection,
        config.addonID,
    );
    registered = true;
    registerSelectionPane();
    registerFavoritesPane();
    // Clean old cards left by an interrupted development build.
    for (const reader of Zotero.Reader._readers || []) {
        try {
            if (reader._iframeWindow?.document)
                clearOrphans(reader._iframeWindow.document);
        } catch {
            recordDiagnostic("selection_orphan_cleanup_failed");
        }
    }
    if (Zotero.Notifier?.registerObserver)
        tabObserver = Zotero.Notifier.registerObserver(
            {
                notify(event, type, ids) {
                    if (
                        type !== "tab" ||
                        (event !== "select" && event !== "close")
                    )
                        return;
                    for (const state of states.values()) {
                        if (
                            event === "close" &&
                            ids.some((id) => String(id) === state.reader.tabID)
                        )
                            dispose(state);
                        else if (
                            event === "select" &&
                            !ids.some((id) => String(id) === state.reader.tabID)
                        ) {
                            state.onStreamEnd?.("已切换论文，生成已停止。");
                            invalidate(state);
                            dismiss(state);
                        }
                    }
                },
            },
            ["tab"],
            "pdf2zh-selection",
        );
}

export function unregisterSelectionTranslation(): void {
    if (!registered) return;
    registered = false;
    for (const state of states.values()) dispose(state);
    states.clear();
    clearSourceReturnControls();
    unregisterSelectionPane();
    unregisterFavoritesPane();
    if (tabObserver) Zotero.Notifier.unregisterObserver(tabObserver);
    tabObserver = undefined;
    Zotero.Reader.unregisterEventListener(
        "renderTextSelectionPopup",
        onSelection,
    );
}

/** Dismiss work using old sources when a selection setting or dictionary changes. */
export function resetSelectionTranslation(): void {
    for (const state of states.values()) dismiss(state, true);
}
