import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { URL } from "node:url";
import path from "node:path";
import ts from "typescript";
import { noticeModules } from "./noticeFixture.mjs";

const formatting = {};
const favoritesCode = ts.transpileModule(
    fs.readFileSync(
        new URL("../src/modules/selectionFavorites.ts", import.meta.url),
        "utf8",
    ),
    {
        compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2022,
        },
    },
).outputText;
const strings = Object.fromEntries(
    [
        ...fs
            .readFileSync(
                new URL("../addon/locale/zh-CN/addon.ftl", import.meta.url),
                "utf8",
            )
            .matchAll(/^([\w-]+) = (.+)$/gm),
    ].map((m) => [m[1], m[2].trim()]),
);
new Function(
    "exports",
    ts.transpileModule(
        fs.readFileSync(
            new URL("../src/modules/selectionFormatting.ts", import.meta.url),
            "utf8",
        ),
        {
            compilerOptions: { module: ts.ModuleKind.CommonJS },
        },
    ).outputText,
)(formatting);

const sentenceModule = {};
new Function(
    "exports",
    ts.transpileModule(
        fs.readFileSync(
            new URL("../src/modules/sourceSentence.ts", import.meta.url),
            "utf8",
        ),
        {
            compilerOptions: {
                module: ts.ModuleKind.CommonJS,
                target: ts.ScriptTarget.ES2022,
            },
        },
    ).outputText,
)(sentenceModule);

function fixture() {
    const auxiliaryRequests = [];
    const dictionaryCalls = [];
    const requests = [],
        cards = [],
        timers = new Map(),
        handlers = [],
        watches = [],
        logs = [],
        fallbacks = [];
    const state = {
        entries: [],
        favoriteChecks: 0,
        noteWrites: [],
        autoDictionary: false,
        auxiliaryRespond: undefined,
        provider: "bing",
        service: "openai",
        cliPath: undefined,
        reasoningEffort: undefined,
        selectionApiKey: "",
        model: true,
        profileReads: 0,
        engineChecks: 0,
        contextReads: 0,
        contextText: "page context",
        dictionary: undefined,
        dictionaryFail: false,
        createFail: false,
        renderFail: false,
        respond: async () => ({ matched: false }),
    };
    let timerId = 0,
        notify;
    const files = new Map(),
        favorites = {};
    new Function(
        "require",
        "exports",
        "Zotero",
        "IOUtils",
        "PathUtils",
        favoritesCode,
    )(
        () => ({ config: { addonRef: "test" } }),
        favorites,
        {
            DataDirectory: { dir: "/data" },
            Libraries: { get: () => ({ libraryType: "user" }) },
        },
        {
            exists: async (p) => {
                state.favoriteChecks++;
                return files.has(p);
            },
            readUTF8: async (p) => files.get(p),
            makeDirectory: async () => {},
            writeUTF8: async (p, value) => {
                if (state.favoriteWrite) await state.favoriteWrite();
                if (state.favoriteFail) throw Error("disk full");
                files.set(p, value);
            },
        },
        { ...path, parent: path.dirname },
    );
    const exports = {};
    const imports = {
        "./managedEngine": {
            ensureEngine: async () => {
                state.engineChecks++;
            },
        },
        "../utils/locale": { getString: (key) => strings[key] || key },
        "./userNotice": noticeModules()("./userNotice"),
        "./profileStore": { loadProfiles: () => [] },
        "./llmApiManager": { profileLabel: (p) => p.key },
        "./selectionAudio": { stopSelectionAudio() {} },
        "./selectionFavorites": favorites,
        "./sourceSentence": sentenceModule,
        "./sourcePosition": {
            pageGlyphs: async () => [],
            paragraphPosition: (_chars, _page, text) => ({ text }),
            markParagraph: (_reader, mark) => {
                state.marked = mark.text;
                return () => {};
            },
        },
        "./sourceLookup": {
            clearSourceReturnControls() {},
            readSourceBinding: async () => state.sourceBinding,
            isOriginalSide: () => false,
            matchSourceParagraphs: () => ({
                page: 2,
                candidates: [state.sourceParagraph || "The source paragraph."],
                uncertain: false,
            }),
            openSourcePage: async (_lib, _binding, _page, text) => {
                state.jumpText = text;
                state.openedSource = true;
            },
        },
        "./selectionNote": {
            async saveSelectionNote(reader, excerpt) {
                state.noteWrites.push({ itemID: reader.itemID, ...excerpt });
                if (state.writeNote) await state.writeNote();
            },
        },
        "./selectionFavoritesPane": {
            registerFavoritesPane() {},
            unregisterFavoritesPane() {},
        },
        "./selectionDictionaryService": {
            createDictionaryRequest: () => ({
                abort() {},
                async lookup(text) {
                    dictionaryCalls.push({
                        text,
                        source: state.dictionarySource || "ecdict",
                    });
                    if (state.dictionaryFail)
                        return {
                            status: "error",
                            source: "ecdict",
                            message: "离线词典读取失败，请重新安装或导入词库。",
                        };
                    return state.dictionary
                        ? {
                              status: "hit",
                              source: "ecdict",
                              entry: state.dictionary,
                          }
                        : { status: "miss", source: "youdao" };
                },
            }),
        },
        "./selectionFormatting": formatting,
        "../../package.json": { config: { addonID: "test-addon" } },
        "../utils/prefs": {
            setPref(name, value) {
                if (name === "selectionTranslationProvider")
                    state.provider = value;
                else if (name === "selectionApiKey")
                    state.selectionApiKey = value;
                else if (name === "selectionDictionary")
                    state.dictionarySource = value;
            },
            getPref: (name) =>
                name === "selectionApiKey"
                    ? state.selectionApiKey
                    : name === "selectionDictionary"
                      ? state.dictionarySource || "ecdict"
                      : name === "selectionAutoDictionary"
                        ? state.autoDictionary
                        : state.provider,
        },
        "./pdf2zhHelper": {
            PDF2zhHelperFactory: {
                getServerConfig: (includeProfile = true, profileKey) => {
                    if (includeProfile) state.profileReads++;
                    if (includeProfile && profileKey === "deleted")
                        throw new Error("所选划词模型已删除，请重新选择。");
                    return {
                        serverUrl: "http://localhost:8890",
                        sourceLang: "en",
                        targetLang: "zh-CN",
                        service: state.service,
                        apiConfig:
                            includeProfile && state.model
                                ? {
                                      model: profileKey || "test-model",
                                      ...(state.service === "codex"
                                          ? {
                                                service: state.service,
                                                cliPath: state.cliPath,
                                                reasoningEffort:
                                                    state.reasoningEffort,
                                                ...(state.proxyMode
                                                    ? {
                                                          proxyMode:
                                                              state.proxyMode,
                                                          proxyUrl:
                                                              state.proxyUrl,
                                                      }
                                                    : {}),
                                            }
                                          : {}),
                                  }
                                : null,
                    };
                },
            },
        },
        "./selectionContext": {
            getSelectionContext: async () => {
                state.contextReads++;
                return state.contextText;
            },
        },
        "./selectionDictionary": {
            lookupDictionary: async () => {
                if (state.dictionaryFail) throw new Error("broken resource");
                return state.dictionary;
            },
        },
        "./glossaryStore": { loadGlossaryEntries: () => state.entries },
        "./diagnostics": { recordDiagnostic: (event) => logs.push(event) },
        "./selectionEvents": {
            watchSelectionDocuments: (_doc, _owner, callbacks) => {
                watches.push(callbacks);
                return () => {
                    callbacks.cleaned = true;
                };
            },
        },
        "./selectionRequest": {
            createSelectionRequest: () => {
                const request = {
                    aborted: false,
                    abort() {
                        this.aborted = true;
                    },
                    async post(url, body, timeoutMs) {
                        if (
                            url.endsWith("selection-capabilities") ||
                            body.allowGenerate === false
                        ) {
                            auxiliaryRequests.push({
                                url,
                                body,
                                timeoutMs,
                                request,
                            });
                            if (state.auxiliaryRespond)
                                return state.auxiliaryRespond({ url, body });
                            return {
                                ok: true,
                                data: url.endsWith("selection-capabilities")
                                    ? { selectionLearning: true }
                                    : { status: "miss" },
                            };
                        }
                        requests.push({ url, body, timeoutMs, request });
                        const data = await state.respond({ url, body });
                        return { ok: data?.ok !== false, data };
                    },
                };
                return request;
            },
        },
        "./selectionPane": {
            registerSelectionPane() {},
            unregisterSelectionPane() {},
        },
        "./selectionPopup": {
            selectionElement: (doc, tag) => doc.createElement(tag),
        },
        "./selectionView": {
            createSelectionView: (
                _reader,
                _doc,
                _anchor,
                selected,
                action,
                onClose,
            ) => {
                if (state.createFail) throw new Error("constructor failed");
                const popup = {
                    card: { contains: (node) => node === "inside" },
                    alive: true,
                    pinned: false,
                    selected,
                    action,
                    updates: [],
                    setLearning(value) {
                        this.learning = value;
                    },
                    setControls(value) {
                        this.controls = value;
                    },
                    showNotice(value) {
                        this.notice = value;
                    },
                    stream(text, origin) {
                        this.updates.push({
                            kind: "translation",
                            text,
                            origin,
                        });
                    },
                    loading(text) {
                        this.result = undefined;
                        this.updates.push(text);
                    },
                    render(result) {
                        if (state.renderFail) throw new Error("render failed");
                        this.result = result;
                        this.updates.push(result);
                    },
                    updateSelection(text, kind) {
                        this.selected = text;
                        this.action = kind;
                        this.result = undefined;
                    },
                    close() {
                        this.alive = false;
                        onClose();
                    },
                };
                cards.push(popup);
                return popup;
            },
        },
    };
    const code = ts.transpileModule(
        fs.readFileSync(
            new URL("../src/modules/selectionTranslate.ts", import.meta.url),
            "utf8",
        ),
        {
            compilerOptions: {
                module: ts.ModuleKind.CommonJS,
                target: ts.ScriptTarget.ES2022,
            },
        },
    ).outputText;
    new Function(
        "require",
        "exports",
        "Zotero",
        "IOUtils",
        "setTimeout",
        "clearTimeout",
        code,
    )(
        (name) => imports[name],
        exports,
        {
            Reader: {
                _readers: [],
                registerEventListener: (_type, h) => handlers.push(h),
                unregisterEventListener: () => handlers.pop(),
            },
            Items: {
                get: (id) => ({
                    key: `PAPER${id}`,
                    libraryID: 1,
                    getField: () => "Paper title",
                    getFilePathAsync: async () => "/paper.pdf",
                }),
            },
            getMainWindow: () => ({ document: {}, crypto: globalThis.crypto }),
            Notifier: {
                registerObserver: (observer) => {
                    notify = observer.notify;
                    return "observer";
                },
                unregisterObserver() {},
            },
        },
        {
            stat: async () => ({ size: 10, lastModified: 1 }),
            computeHexDigest: async () => "sha256",
        },
        (callback, delay) => {
            const id = ++timerId;
            timers.set(id, { callback, delay });
            return id;
        },
        (id) => timers.delete(id),
    );
    const reader = { type: "pdf", itemID: 7, tabID: "tab1" };
    const doc = {
        querySelectorAll: () => [],
        getElementById: (id) =>
            fallbacks.find((n) => n.id === id && !n.removed),
        body: { append: (node) => fallbacks.push(node) },
        createElement: (tag) => ({
            tag,
            style: {},
            children: [],
            textContent: "",
            setAttribute() {},
            append(...nodes) {
                this.children.push(...nodes);
            },
            remove() {
                this.removed = true;
            },
            addEventListener() {},
        }),
    };
    function select(text, currentReader = reader) {
        let anchor;
        handlers[0]({
            reader: currentReader,
            doc,
            params: {
                annotation: {
                    text,
                    pageLabel: "iv",
                    position: { pageIndex: 4, rects: [1, 2, 3, 4] },
                },
            },
            append: (node) => {
                anchor = node;
            },
        });
        return anchor;
    }
    async function flush() {
        for (let i = 0; i < 30; i++) await Promise.resolve();
    }
    async function advance() {
        for (const [id, task] of [...timers]) {
            assert.equal(task.delay, 400);
            timers.delete(id);
            task.callback();
        }
        await flush();
    }
    exports.registerSelectionTranslation();
    return {
        ...exports,
        requests,
        auxiliaryRequests,
        dictionaryCalls,
        cards,
        state,
        favorites,
        select,
        advance,
        flush,
        timers,
        watches,
        logs,
        fallbacks,
        notify: (...args) => notify(...args),
    };
}
const memory = {
    matched: true,
    source: "Source paragraph",
    translation: "已有译文",
    matchType: "exact",
    page: 5,
};
const last = (f) => f.cards.at(-1)?.updates.at(-1);

test("selections without favorite controls do not load the favorites library", async () => {
    const f = fixture();
    f.state.respond = async () => memory;
    f.select("A full sentence with many words.");
    await f.advance();
    assert.equal(f.cards[0].controls.onFavorite, undefined);
    assert.equal(f.state.favoriteChecks, 0);
    f.select("learning");
    await f.advance();
    assert.ok(f.state.favoriteChecks > 0);
});

test("favorite star toggles the current occurrence while preserving other papers and explicit snapshot updates", async () => {
    const f = fixture();
    f.state.dictionary = { text: "学习", origin: "词典" };
    f.select("learning");
    await f.advance();
    const card = f.cards[0];
    let notifications = 0;
    f.favorites.watchFavorites(() => notifications++);
    card.controls.onFavorite();
    await f.flush();
    assert.equal(card.controls.favorite, true);
    const [saved] = await f.favorites.listFavorites();
    assert.equal(saved.meaning, "学习");
    await f.favorites.saveFavorite({
        ...saved,
        id: "other-paper",
        attachmentKey: "OTHER",
    });
    card.controls.onMeaning("学问");
    card.controls.onUpdateFavorite();
    await f.flush();
    assert.equal((await f.favorites.listFavorites())[0].meaning, "学问");
    assert.equal(card.controls.favorite, true);
    const contextReads = f.state.contextReads;
    card.controls.onFavorite();
    await f.flush();
    assert.equal(card.controls.favorite, false);
    assert.equal(card.notice, "已取消收藏。");
    assert.equal(
        f.state.contextReads,
        contextReads,
        "removal does not read context or call models",
    );
    assert.deepEqual(
        (await f.favorites.listFavorites()).map((e) => e.id),
        ["other-paper"],
    );
    assert.equal(notifications, 4, "deletion notifies the favorites pane");
    card.controls.onFavorite();
    await f.flush();
    assert.equal(card.controls.favorite, true);
    assert.equal((await f.favorites.listFavorites()).length, 2);
});

test("favorite actions ignore repeated clicks while writing and retain saved state on removal failure", async () => {
    const f = fixture();
    f.state.dictionary = { text: "学习", origin: "词典" };
    f.select("learning");
    await f.advance();
    const card = f.cards[0];
    let finish;
    const pending = new Promise((resolve) => {
        finish = resolve;
    });
    f.state.favoriteWrite = () => pending;
    card.controls.onFavorite();
    card.controls.onFavorite();
    await f.flush();
    assert.equal(card.controls.favoriteBusy, true);
    finish();
    await f.flush();
    assert.equal(card.controls.favorite, true);
    assert.equal(card.controls.favoriteBusy, false);
    assert.equal((await f.favorites.listFavorites()).length, 1);
    f.state.favoriteFail = true;
    card.controls.onFavorite();
    await f.flush();
    assert.equal(card.controls.favorite, true);
    assert.equal(card.controls.favoriteBusy, false);
    assert.equal((await f.favorites.listFavorites()).length, 1);
    assert.equal(card.notice, "收藏操作失败，请重试。");
    f.state.favoriteFail = false;
    card.controls.onFavorite();
    await f.flush();
    assert.equal(card.controls.favorite, false);
    assert.equal((await f.favorites.listFavorites()).length, 0);
});

test("word routing is lexical, language-aware, and does not confuse three-word sentences with words", () => {
    const f = fixture();
    for (const word of ["requiring", "SELF-ATTENTION", "don't", "researcher’s"])
        assert.deepEqual(f.selectionRoute(word, "en", "zh-CN"), {
            dictionary: true,
            action: "lookup",
        });
    for (const phrase of ["machine learning", "I am fine", "in\nterms of"])
        assert.deepEqual(f.selectionRoute(phrase, "en", "zh-CN"), {
            dictionary: true,
            action: "translate",
        });
    for (const text of [
        "I am fine.",
        "This is a longer sentence",
        "中文",
        "123",
        "",
    ])
        assert.deepEqual(f.selectionRoute(text, "en", "zh-CN"), {
            dictionary: false,
            action: "translate",
        });
    assert.equal(f.selectionRoute("word", "de", "zh-CN").dictionary, false);
    assert.equal(f.selectionRoute("word", "en", "ja").dictionary, false);
});

test("word tabs request translation only on demand and retain independent results and sources", async () => {
    const f = fixture();
    f.state.dictionary = { text: "需要", origin: "离线词典" };
    f.state.respond = async () => memory;
    f.select("requiring");
    await f.advance();
    assert.equal(f.requests.length, 0);
    assert.equal(f.auxiliaryRequests.length, 0);
    const card = f.cards[0];
    card.controls.onMode("translate");
    await f.flush();
    assert.equal(last(f).text, memory.translation);
    assert.equal(f.requests.length, 1);
    card.controls.onMode("lookup");
    await f.flush();
    assert.equal(last(f).text, "需要");
    assert.equal(f.dictionaryCalls.length, 1);
    card.controls.onDictionary("youdao");
    await f.flush();
    assert.equal(f.dictionaryCalls.length, 2);
    card.controls.onMode("translate");
    await f.flush();
    assert.equal(f.requests.length, 1);
    card.controls.onMode("lookup");
    await f.flush();
    card.controls.onDictionary("ecdict");
    await f.flush();
    assert.equal(f.dictionaryCalls.length, 2);
    assert.equal(f.state.provider, "bing");
    f.select("I am fine");
    await f.advance();
    assert.equal(card.action, "translate");
    card.controls.onMode("lookup");
    await f.flush();
    assert.equal(card.action, "lookup");
    assert.equal(f.dictionaryCalls.at(-1).text, "I am fine");
});

test("switching away from an unfinished translation aborts it and ignores its late response", async () => {
    const f = fixture();
    f.state.dictionary = { text: "需要", origin: "离线词典" };
    let finish;
    f.state.respond = () =>
        new Promise((resolve) => {
            finish = resolve;
        });
    f.select("requiring");
    await f.advance();
    const card = f.cards[0];
    card.controls.onMode("translate");
    await f.flush();
    const request = f.requests[0];
    card.controls.onMode("lookup");
    await f.flush();
    assert.equal(request.request.aborted, true);
    finish(memory);
    await f.flush();
    assert.equal(last(f).text, "需要");
    assert.equal(f.dictionaryCalls.length, 1);
    f.state.respond = async () => memory;
    card.controls.onMode("translate");
    await f.flush();
    assert.equal(f.requests.length, 2);
    assert.equal(last(f).text, memory.translation);
});

test("late failed dictionary enrichment cannot replace a newer definition", async () => {
    const f = fixture();
    f.state.autoDictionary = true;
    let finish;
    f.state.respond = () => new Promise((resolve) => (finish = resolve));
    f.select("bank");
    await f.advance();
    assert.equal(f.requests[0].body.mode, "dictionary");
    f.state.dictionary = { text: "学习", origin: "词典" };
    f.select("learning");
    await f.advance();
    assert.equal(f.requests[0].request.aborted, true);
    finish({ ok: false, code: "selection_cancelled" });
    await f.flush();
    assert.equal(last(f).text, "学习");
    assert.equal(f.cards.length, 1);
});

test("retry keeps the active translation tab and ignores repeated clicks from the old view", async () => {
    const f = fixture();
    f.state.dictionary = { text: "词典释义", origin: "词典" };
    f.state.respond = async () => ({ ok: false, code: "provider_error" });
    f.select("bank");
    await f.advance();
    const card = f.cards[0];
    card.controls.onMode("translate");
    await f.flush();
    assert.equal(last(f).kind, "error");
    const retry = card.learning.onRefresh;
    const staleMode = card.controls.onMode;
    f.state.respond = async () => memory;
    retry();
    retry();
    await f.flush();
    assert.equal(card.action, "translate");
    assert.equal(last(f).text, memory.translation);
    assert.equal(f.requests.length, 2);
    staleMode("lookup");
    await f.flush();
    assert.equal(card.action, "translate");
});

test("pinned cards keep their own tab controls when returning to a paper", async () => {
    const f = fixture();
    f.state.dictionary = { text: "释义", origin: "词典" };
    f.state.respond = async () => memory;
    f.select("bank");
    await f.advance();
    const card = f.cards[0];
    card.pinned = true;
    f.notify("select", "tab", ["other"]);
    f.notify("select", "tab", ["tab1"]);
    card.controls.onMode("translate");
    await f.flush();
    assert.equal(last(f).text, memory.translation);
});

test("edited input recalculates its default mode and never reuses another selection's results", async () => {
    const f = fixture();
    f.state.dictionary = { text: "学习", origin: "词典" };
    f.state.respond = async () => memory;
    f.select("learning");
    await f.advance();
    const card = f.cards[0];
    card.controls.onSubmit("machine learning");
    await f.flush();
    assert.equal(card.action, "translate");
    assert.equal(f.dictionaryCalls.length, 1);
    card.controls.onSubmit("learning");
    await f.flush();
    assert.equal(card.action, "lookup");
    assert.equal(f.dictionaryCalls.length, 2);
});

test("selection automatically opens after 400 ms without action buttons; repeated hooks deduplicate", async () => {
    const f = fixture();
    f.state.respond = async () => memory;
    const anchor = f.select("Selected sentence");
    assert.equal(anchor.tag, "span");
    assert.equal(anchor.children.length, 0);
    assert.equal(f.cards.length, 0);
    assert.equal(f.requests.length, 0);
    f.select("Selected sentence");
    assert.equal(f.timers.size, 1);
    await f.advance();
    assert.equal(f.requests.length, 1);
    assert.equal(last(f).kind, "translation");
    f.select("Selected sentence");
    await f.advance();
    assert.equal(f.requests.length, 1);
});

test("rapid selection changes only query the last selection", async () => {
    const f = fixture();
    f.state.respond = async () => memory;
    f.select("Sentence A.");
    f.select("Sentence B.");
    f.select("Sentence C.");
    await f.advance();
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0].body.text, "Sentence C.");
});

test("dictionary and separately labeled language-specific glossary require no server", async () => {
    const f = fixture();
    f.state.dictionary = {
        text: "a. 无条件的",
        phonetic: "phonetic",
        origin: "离线词典",
    };
    f.select("Unconditional");
    await f.advance();
    assert.equal(last(f).text, "a. 无条件的");
    f.state.entries = [
        { source: "architecture", target: "wrong", tgt_lng: "ja" },
        { source: "architecture", target: "物理设备", tgt_lng: "zh-CN" },
    ];
    f.select("ARCHITECTURE");
    await f.advance();
    assert.equal(last(f).text, "a. 无条件的");
    assert.match(last(f).notice, /手工术语表：物理设备/);
    assert.equal(f.requests.length, 0);
});

test("exact and incomplete memory keep types and never use external translation", async () => {
    const f = fixture();
    f.state.respond = async () => ({ ...memory, formattingIncomplete: true });
    f.select("unknown sentence");
    await f.advance();
    assert.equal(last(f).kind, "translation");
    assert.equal(last(f).incomplete, true);
    f.state.respond = async () => ({ ...memory, matchType: "exact" });
    f.select("Source paragraph");
    await f.advance();
    assert.equal(last(f).kind, "translation");
    assert.ok(f.requests.every((r) => r.url.endsWith("translation-lookup")));
});

test("miss automatically requests concise translation and accepts cache; HTTP errors are sanitized", async () => {
    const f = fixture();
    f.state.respond = async ({ url }) =>
        url.endsWith("translation-lookup")
            ? { matched: false }
            : { translation: "新译文", provider: "openai", cached: true };
    f.select("new sentence");
    await f.advance();
    assert.equal(f.requests.length, 2);
    assert.equal(f.requests[1].body.mode, "translate");
    assert.equal(f.requests[1].timeoutMs, 50000);
    assert.equal(last(f).origin, "模型 · AI 译文 · 本地缓存");
    for (const code of ["provider_timeout", "invalid_config", "empty_output"]) {
        f.state.respond = async ({ url }) =>
            url.endsWith("translation-lookup")
                ? { matched: false }
                : { ok: false, code, message: "secret-provider-body" };
        f.select(code);
        await f.advance();
        assert.equal(last(f).kind, "error");
        assert.doesNotMatch(last(f).text, /secret-provider-body/);
    }
});

test("memory failure is not a miss; offline glossary still works", async () => {
    const f = fixture();
    f.state.respond = async () => {
        throw new Error("offline");
    };
    f.select("many selected words in sentence");
    await f.advance();
    assert.equal(last(f).kind, "error");
    assert.equal(f.requests.length, 1);
    f.state.entries = [
        {
            source: "many selected words in sentence two",
            target: "术语",
            tgt_lng: "zh-CN",
        },
    ];
    f.select("many selected words in sentence two");
    await f.advance();
    assert.equal(last(f).text, "术语");
    assert.ok(f.requests.every((r) => r.url.endsWith("translation-lookup")));
});

test("broken dictionary reports an error without backend or model requests", async () => {
    const f = fixture();
    f.state.dictionaryFail = true;
    f.state.respond = async () => memory;
    f.select("word");
    await f.advance();
    assert.match(last(f).text, /词典读取失败/);
    f.state.respond = async () => ({ matched: false });
    f.select("secondword");
    await f.advance();
    assert.equal(last(f).kind, "error");
    assert.match(last(f).text, /词典读取失败/);
    assert.equal(f.requests.length, 0);
    assert.equal(f.auxiliaryRequests.length, 0);
});

test("close during request aborts wait, ignores late result and suppresses same selection until new physical interaction", async () => {
    const f = fixture();
    let finish;
    f.state.respond = () => new Promise((r) => (finish = r));
    f.select("Sentence A.");
    await f.advance();
    const card = f.cards[0];
    card.close();
    assert.ok(f.requests[0].request.aborted);
    finish(memory);
    await f.flush();
    assert.ok(card.updates.every((x) => typeof x === "string"));
    f.select("Sentence A.");
    await f.advance();
    assert.equal(f.cards.length, 1);
    f.watches[0].input({ target: "outside" });
    f.state.respond = async () => memory;
    f.select("Sentence A.");
    await f.advance();
    assert.equal(f.cards.length, 2);
    assert.equal(last(f).text, "已有译文");
});

test("selection B invalidates A without stacking cards; native menu rerender doesn't cancel pending result", async () => {
    const f = fixture();
    let finish;
    f.state.respond = () => new Promise((r) => (finish = r));
    f.select("Sentence A.");
    await f.advance();
    f.select("Sentence A.");
    assert.equal(f.requests.length, 1);
    f.select("Sentence B.");
    assert.ok(f.requests[0].request.aborted);
    f.state.respond = async () => ({ ...memory, translation: "Sentence B." });
    await f.advance();
    finish({ ...memory, translation: "old A" });
    await f.flush();
    assert.equal(last(f).text, "Sentence B.");
    assert.equal(f.cards.length, 1);
});

test("pending selection is cancelled by outside click, Escape or tab change", async () => {
    for (const mode of ["outside", "escape", "tab"]) {
        const f = fixture();
        f.select("Sentence A.");
        if (mode === "outside") f.watches[0].input({ target: "outside" });
        if (mode === "escape") f.watches[0].escape();
        if (mode === "tab") f.notify("select", "tab", ["other"]);
        await f.advance();
        assert.equal(f.requests.length, 0);
        assert.equal(f.cards.length, 0);
    }
});

test("native source menu clicks keep an unpinned view alive while switching dictionary or translation service", async () => {
    for (const mode of ["lookup", "translate"]) {
        const f = fixture();
        f.state.dictionary = { text: "学习", origin: "离线词典" };
        f.state.respond = async () => memory;
        f.select(mode === "lookup" ? "learning" : "A selected sentence.");
        await f.advance();
        const view = f.cards[0];
        const source = {};
        view.card.ownerDocument = { activeElement: source };
        view.card.contains = () => {
            throw new Error("Cannot compare chrome menu nodes in the Reader");
        };
        view.card.querySelector = (selector) =>
            selector === "select.st-source" ? source : null;
        const nativeMenuItem = {
            closest: (selector) =>
                selector === "#ContentSelectDropdown" ? {} : null,
        };
        f.watches[0].input({ target: nativeMenuItem });
        assert.equal(view.alive, true);
        assert.equal(view.pinned, false);
        if (mode === "lookup") view.controls.onDictionary("youdao");
        else view.controls.onTranslation("profile");
        await f.flush();
        assert.equal(f.cards.length, 1);
        assert.equal(view.alive, true);
        assert.equal(
            mode === "lookup" ? f.state.dictionarySource : f.state.provider,
            mode === "lookup" ? "youdao" : "profile",
        );
    }
});

test("native menu protection is limited to the focused source selector and its own dropdown", async () => {
    for (const interaction of ["outside", "other-menu", "blurred-source"]) {
        const f = fixture();
        f.state.respond = async () => memory;
        f.select("A selected sentence.");
        await f.advance();
        const view = f.cards[0];
        const source = {};
        view.card.ownerDocument = {
            activeElement: interaction === "blurred-source" ? {} : source,
        };
        view.card.querySelector = () => source;
        const target = {
            closest: () => (interaction === "blurred-source" ? {} : null),
        };
        f.watches[0].input({ target });
        assert.equal(view.alive, false, interaction);
    }
});

test("pin keeps one card and next selection updates it; Escape always closes", async () => {
    const f = fixture();
    f.state.respond = async () => memory;
    f.select("Sentence A.");
    await f.advance();
    f.cards[0].pinned = true;
    f.watches[0].dismiss({ target: "outside" });
    assert.equal(f.cards[0].alive, true);
    f.watches[0].input({ target: "inside" });
    f.select("Sentence A.");
    await f.advance();
    assert.equal(f.requests.length, 1);
    f.select("Sentence B.");
    await f.advance();
    assert.equal(f.cards.length, 1);
    assert.equal(f.cards[0].selected, "Sentence B.");
    assert.equal(f.cards[0].pinned, true);
    f.watches[0].escape();
    assert.equal(f.cards[0].alive, false);
});

test("constructor and rendering failures leave a nonempty closeable fallback without changing native menu", async () => {
    for (const mode of ["createFail", "renderFail"]) {
        const f = fixture();
        f.state[mode] = true;
        f.state.respond = async () => memory;
        const anchor = f.select("Sentence A.");
        await f.advance();
        assert.equal(anchor.textContent, "");
        assert.ok(f.fallbacks.at(-1).textContent);
        assert.equal(f.fallbacks.at(-1).children.at(-1).textContent, "关闭");
        f.watches[0].escape();
        assert.equal(f.fallbacks.at(-1).removed, true);
        assert.ok(f.cards.every((c) => !c.alive));
        assert.ok(f.logs.some((e) => e.endsWith("failed")));
    }
});

test("malformed successful server response is an error, not a blank result", async () => {
    const f = fixture();
    f.state.respond = async () => ({ ...memory, translation: "" });
    f.select("Sentence A.");
    await f.advance();
    assert.equal(last(f).kind, "error");
    assert.equal(f.requests.length, 1);
});

test("Reader disposal and plugin shutdown cancel and unregister", async () => {
    const f = fixture();
    f.select("Sentence A.");
    f.watches[0].dispose();
    await f.advance();
    assert.equal(f.cards.length, 0);
    assert.ok(f.watches[0].cleaned);
    f.select("Sentence B.");
    f.unregisterSelectionTranslation();
    await f.advance();
    assert.equal(f.requests.length, 0);
    assert.ok(f.watches.every((w) => w.cleaned));
});

test("contained memory is folded reference, never a sentence result; free requests omit model and context", async () => {
    const f = fixture();
    f.state.model = false;
    f.state.respond = async ({ url }) =>
        url.endsWith("translation-lookup")
            ? { ...memory, matchType: "contained", formattingIncomplete: true }
            : { translation: "仅所选句子", provider: "bing" };
    f.select("A key challenge is how to train models.");
    await f.advance();
    assert.equal(last(f).text, "仅所选句子");
    assert.equal(last(f).reference.text, "已有译文");
    assert.equal(last(f).reference.incomplete, true);
    const body = f.requests[1].body;
    assert.equal(body.selectionProvider, "bing");
    assert.equal(body.memoryPolicy, "exact");
    assert.equal(body.context, "");
    assert.equal(body.service, "bing");
    assert.equal("llm_api" in body, false);
    assert.equal(f.state.profileReads, 1);
    assert.equal(f.state.contextReads, 0);
});

test("legacy MyMemory preference now requests Bing without model credentials", async () => {
    const f = fixture();
    f.state.provider = "mymemory";
    f.state.model = false;
    f.state.respond = async ({ url }) =>
        url.endsWith("translation-lookup")
            ? { matched: false }
            : { translation: "自注意力", provider: "bing", cached: false };
    f.select("self attention");
    await f.advance();
    assert.equal(f.requests[1].body.selectionProvider, "bing");
    assert.equal(f.requests[1].body.service, "bing");
    assert.equal("llm_api" in f.requests[1].body, false);
    assert.equal(last(f).text, "自注意力");
    assert.equal(last(f).origin, "必应 · 在线翻译");
    assert.equal(f.state.profileReads, 1);
});

test("free failure retains folded paragraph reference and never falls back to profile", async () => {
    const f = fixture();
    f.state.respond = async ({ url }) =>
        url.endsWith("translation-lookup")
            ? { ...memory, matchType: "contained" }
            : { ok: false, code: "provider_quota" };
    f.select("A key challenge is how to train models.");
    await f.advance();
    assert.equal(last(f).kind, "error");
    assert.equal(last(f).reference.text, "已有译文");
    assert.equal(f.requests.length, 2);
    assert.equal(f.state.profileReads, 1);
});

test("a cache miss shares engine, capabilities and context only within the initial translation", async () => {
    const f = fixture();
    f.state.provider = "profile";
    f.state.auxiliaryRespond = async ({ url }) => ({
        ok: true,
        data: url.endsWith("selection-capabilities")
            ? { selectionLearning: true, selectionStream: true }
            : { status: "miss" },
    });
    f.state.respond = async ({ url }) =>
        url.endsWith("translation-lookup")
            ? { matched: false }
            : { translation: "生成结果", provider: "openai" };
    const assertChecks = (count) => {
        assert.equal(f.state.engineChecks, count);
        assert.equal(f.state.contextReads, count);
        assert.equal(
            f.auxiliaryRequests.filter(({ url }) =>
                url.endsWith("selection-capabilities"),
            ).length,
            count,
        );
    };
    f.select("Initial selected sentence.");
    await f.advance();
    assert.equal(last(f).text, "生成结果");
    assert.match(f.requests.at(-1).url, /translate-text\/stream$/);
    assertChecks(1);
    f.state.contextText = "new page context";
    f.cards[0].learning.onRefresh();
    await f.flush();
    assertChecks(2);
    assert.equal(f.requests.at(-1).body.context, "new page context");
    f.select("Another selection from a different paragraph.");
    await f.advance();
    assertChecks(3);
});

test("a failed cache probe does not suppress a fresh capability check for generation", async () => {
    const f = fixture();
    f.state.provider = "profile";
    let attempts = 0;
    f.state.auxiliaryRespond = async () => {
        if (++attempts === 1) throw new Error("temporary failure");
        return { ok: true, data: { selectionStream: true } };
    };
    f.state.respond = async ({ url }) =>
        url.endsWith("translation-lookup")
            ? { matched: false }
            : { translation: "恢复结果" };
    f.select("A sentence after a temporary connection failure.");
    await f.advance();
    assert.equal(last(f).text, "恢复结果");
    assert.equal(attempts, 2);
    assert.match(f.requests.at(-1).url, /translate-text\/stream$/);
});

test("manual profile selection uses existing config; settings change cancels pending work", async () => {
    const f = fixture();
    f.state.provider = "profile";
    f.state.respond = async ({ url }) =>
        url.endsWith("translation-lookup")
            ? { matched: false }
            : { translation: "模型选句", provider: "openai" };
    f.select("A key challenge is how to train models.");
    await f.advance();
    assert.equal(f.requests[1].body.llm_api.model, "test-model");
    assert.equal(f.requests[1].body.context, "page context");
    f.select("Another selected sentence.");
    f.resetSelectionTranslation();
    await f.advance();
    assert.equal(f.requests.length, 2);
    assert.equal(f.cards[0].alive, false);
});

test("old server contained response is an upgrade error instead of falsely aligned text", async () => {
    const f = fixture();
    f.state.respond = async ({ url }) =>
        url.endsWith("translation-lookup")
            ? { matched: false }
            : {
                  ...memory,
                  matchType: "contained",
                  provider: "translation-memory",
              };
    f.select("A key challenge is how to train models.");
    await f.advance();
    assert.equal(last(f).kind, "error");
    assert.match(last(f).text, /更新服务端/);
});

test("selection, dictionary, context and refresh use the independent model", async () => {
    const f = fixture();
    f.state.selectionApiKey = "selection-model";
    f.state.provider = "profile";
    const bodies = [];
    const request = {
        post: async (url, body) => {
            if (url.endsWith("selection-capabilities"))
                return { ok: true, data: { selectionLearning: true } };
            bodies.push(body);
            return {
                ok: true,
                data: {
                    translation: "result",
                    model: "selection-model",
                    ...(body.mode === "dictionary"
                        ? { entry: personalEntry }
                        : {}),
                },
            };
        },
    };
    for (const options of [
        {},
        { mode: "dictionary" },
        { mode: "context" },
        { refresh: true },
        { mode: "context", refresh: true },
    ])
        await f.translateSelection(
            request,
            "paper",
            "bank",
            1,
            "context",
            options,
        );
    assert.equal(bodies.length, 5);
    assert.ok(bodies.every((body) => body.llm_api.model === "selection-model"));
    f.state.provider = "bing";
    await f.translateSelection(request, "paper", "sentence", 1, "context");
    assert.equal(bodies.at(-1).llm_api, undefined);
    assert.equal(bodies.at(-1).context, "");
    f.state.provider = "profile";
    f.state.selectionApiKey = "deleted";
    await assert.rejects(
        f.translateSelection(request, "paper", "sentence", 1, "context"),
        /已删除/,
    );
    assert.equal(bodies.length, 6);
});

const personalEntry = {
    headword: "bank",
    senses: [
        {
            chinese: "银行；河岸",
            pos: "n.",
            examples: [{ english: "a river bank", chinese: "河岸" }],
        },
    ],
    usage: "根据搭配区分金融机构与河岸。",
    aiGenerated: true,
};
const personalResult = {
    translation: "银行；河岸",
    entry: personalEntry,
    provider: "personal-dictionary",
    model: "model-a",
    saved: true,
};

test("missing word is enriched once, context waits for click, and context refresh preserves the dictionary", async () => {
    const f = fixture();
    f.state.autoDictionary = true;
    f.state.respond = async ({ body }) =>
        body.mode === "dictionary"
            ? personalResult
            : { translation: "这里指河岸", model: "model-a", saved: true };
    f.select("bank");
    await f.advance();
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0].body.mode, "dictionary");
    assert.equal(f.requests[0].body.context, "");
    assert.equal(f.state.contextReads, 0);
    assert.equal(last(f).origin, "AI 补充 · model-a");
    const card = f.cards[0];
    card.learning.context.onAction();
    await f.flush();
    assert.equal(f.requests[1].body.mode, "context");
    assert.equal(f.requests[1].body.context, "page context");
    assert.equal(card.learning.context.text, "这里指河岸");
    assert.equal(last(f).text.includes("银行"), true);
    card.learning.context.onAction();
    await f.flush();
    assert.equal(f.requests[2].body.cachePolicy, "refresh");
});

test("saved personal dictionary is read without current model and without generation", async () => {
    const f = fixture();
    f.state.model = false;
    f.state.autoDictionary = true;
    f.state.auxiliaryRespond = async ({ url, body }) => ({
        ok: true,
        data: url.endsWith("selection-capabilities")
            ? { selectionLearning: true }
            : body.mode === "dictionary"
              ? { ...personalResult, cached: true }
              : { status: "miss" },
    });
    f.select("bank");
    await f.advance();
    assert.equal(f.requests.length, 0);
    assert.equal(f.state.profileReads, 1);
    assert.equal(last(f).origin, "AI 补充 · model-a · 本地词典");
});

test("dictionary hit shows no supplement and makes no backend request", async () => {
    const f = fixture();
    f.state.dictionary = { text: "原始词典内容", origin: "ECDICT 离线词典" };
    f.state.autoDictionary = true;
    f.select("bank");
    await f.advance();
    assert.equal(f.cards[0].learning.refreshHidden, false);
    f.cards[0].learning.onRefresh();
    await f.flush();
    assert.equal(last(f).text, "原始词典内容");
    assert.equal(f.requests.length, 0);
    assert.equal(f.auxiliaryRequests.length, 0);
});

test("refresh failure retains old result; duplicate refresh is suppressed", async () => {
    const f = fixture();
    f.state.respond = async ({ url }) =>
        url.endsWith("translation-lookup")
            ? memory
            : { translation: "重翻结果", saved: true };
    f.select("A complete sentence from the paper.");
    await f.advance();
    const before = last(f).text;
    let finish;
    f.state.respond = () =>
        new Promise((resolve) => {
            finish = resolve;
        });
    f.cards[0].learning.onRefresh();
    f.cards[0].learning.onRefresh();
    await f.flush();
    assert.equal(
        f.requests.filter((r) => r.body.cachePolicy === "refresh").length,
        1,
    );
    assert.equal(last(f).text, before);
    finish({ ok: false, code: "provider_error" });
    await f.flush();
    assert.equal(last(f).text, before);
    assert.match(f.cards[0].learning.error, /失败|不可用/);
    assert.equal(f.cards[0].learning.busy, false);
});

test("refresh result is read from persistent cache before old full-document memory", async () => {
    const f = fixture();
    f.state.auxiliaryRespond = async ({ url }) => ({
        ok: true,
        data: url.endsWith("selection-capabilities")
            ? { selectionLearning: true }
            : {
                  translation: "已保存的重翻结果",
                  provider: "bing",
                  saved: true,
                  cached: true,
              },
    });
    f.select("A complete sentence from the paper.");
    await f.advance();
    assert.equal(last(f).text, "已保存的重翻结果");
    assert.equal(f.requests.length, 0);
});

test("closing during context request aborts and ignores late response", async () => {
    const f = fixture();
    f.state.dictionary = { text: "通用释义", origin: "ECDICT" };
    f.select("bank");
    await f.advance();
    let finish;
    f.state.respond = () =>
        new Promise((resolve) => {
            finish = resolve;
        });
    const card = f.cards[0];
    card.learning.context.onAction();
    await f.flush();
    const request = f.requests[0].request;
    card.close();
    assert.equal(request.aborted, true);
    finish({ translation: "迟到的解释" });
    await f.flush();
    assert.equal(card.learning.context.text, undefined);
    assert.equal(card.alive, false);
});

test("older backend cannot silently satisfy refresh or trigger an enrichment request", async () => {
    const f = fixture();
    f.state.dictionary = { text: "词典结果", origin: "ECDICT" };
    f.state.auxiliaryRespond = async () => ({ ok: false, data: {} });
    f.select("bank");
    await f.advance();
    f.cards[0].learning.context.onAction();
    await f.flush();
    assert.equal(f.requests.length, 0);
    assert.match(f.cards[0].learning.context.error, /升级/);
    assert.equal(last(f).text, "词典结果");
});

test("unavailable context does not invoke a model or change generic meaning", async () => {
    const f = fixture();
    f.state.dictionary = { text: "银行；河岸", origin: "词典" };
    f.state.contextText = "bank";
    f.select("bank");
    await f.advance();
    f.cards[0].learning.context.onAction();
    await f.flush();
    assert.equal(f.requests.length, 0);
    assert.match(f.cards[0].learning.context.error, /上下文/);
    assert.equal(last(f).text, "银行；河岸");
});

test("failed automatic dictionary generation does not silently issue a second model translation", async () => {
    const f = fixture();
    f.state.autoDictionary = true;
    f.state.provider = "profile";
    f.state.respond = async () => ({ ok: false, code: "provider_timeout" });
    f.select("bank");
    await f.advance();
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0].body.mode, "dictionary");
    assert.equal(last(f).kind, "error");
});

test("missing model waits for explicit translation before Bing fallback", async () => {
    const f = fixture();
    f.state.autoDictionary = true;
    f.state.provider = "profile";
    f.state.model = false;
    f.state.respond = async ({ url }) =>
        url.endsWith("translation-lookup")
            ? { matched: false }
            : { translation: "银行", provider: "bing", saved: true };
    f.select("bank");
    await f.advance();
    assert.equal(last(f).kind, "missing");
    assert.equal(f.requests.length, 0);
    f.cards[0].controls.onMode("translate");
    await f.flush();
    const generated = f.requests.find((r) => r.url.endsWith("translate-text"));
    assert.equal(generated.body.selectionProvider, "bing");
    assert.equal(generated.body.mode, "translate");
    assert.equal("llm_api" in generated.body, false);
    assert.equal(last(f).kind, "translation");
});

test("credential-free dictionary lookup never serializes a null model configuration", async () => {
    const f = fixture();

    f.state.model = false;
    f.state.auxiliaryRespond = async ({ url, body }) => {
        if (url.endsWith("selection-capabilities"))
            return { ok: true, data: { selectionLearning: true } };
        const wire = JSON.parse(JSON.stringify(body));
        assert.equal(wire.mode, "dictionary");
        assert.equal(wire.allowGenerate, false);
        assert.equal("llm_api" in wire, false);
        return { ok: true, data: { ...personalResult, cached: true } };
    };
    f.select("mechanism");
    await f.advance();
    assert.match(last(f).text, /银行/);
    assert.equal(f.cards[0].learning.error, undefined);
    assert.equal(f.state.profileReads, 1);
});

test("empty native popup after scrolling preserves pending and completed results", async () => {
    const f = fixture();
    f.state.respond = async () => memory;
    f.select("selected text");
    f.select("");
    await f.advance();
    assert.equal(last(f).text, "已有译文");
    f.select("");
    assert.equal(f.cards[0].alive, true);
    f.select("selected text");
    await f.advance();
    assert.equal(f.requests.length, 1);
});

test("pinned and sidebar views keep requests on outside clicks but cancel on a PDF tab switch", async () => {
    for (const property of ["pinned", "docked"]) {
        const f = fixture();
        let finish;
        f.state.respond = () =>
            new Promise((resolve) => {
                finish = resolve;
            });
        f.select("selected text");
        await f.advance();
        f.cards[0][property] = true;
        f.watches[0].input({ target: "outside" });
        f.select("");
        if (property === "docked") {
            f.watches[0].escape();
            f.notify("select", "tab", ["other"]);
        }
        assert.equal(f.requests[0].request.aborted, property === "docked");
        finish(memory);
        await f.flush();
        if (property === "docked")
            assert.ok(
                f.cards[0].updates.every((value) => typeof value === "string"),
            );
        else assert.equal(last(f).text, "已有译文");
        assert.equal(f.cards[0].alive, true);
    }
});

test("unconfigured profile falls back to Bing for sentences and refresh, without context or credentials", async () => {
    const f = fixture();
    f.state.provider = "profile";
    f.state.model = false;
    f.state.respond = async ({ url }) =>
        url.endsWith("translation-lookup")
            ? { matched: false }
            : { translation: "基础译文", provider: "bing" };
    f.select("A sentence with no configured model.");
    await f.advance();
    f.cards[0].learning.onRefresh();
    f.cards[0].learning.context.onAction();
    await f.flush();
    assert.equal(f.cards[0].learning.context.actionLabel, undefined);
    assert.match(f.cards[0].learning.context.error, /配置模型/);
    assert.equal(f.state.contextReads, 0);
    assert.ok(
        f.requests
            .filter((r) => r.body.mode === "translate")
            .every(
                (r) =>
                    r.body.selectionProvider === "bing" &&
                    !r.body.llm_api &&
                    !r.body.context,
            ),
    );
});

test("disabled enrichment leaves a miss until explicit translation", async () => {
    const f = fixture();
    f.state.autoDictionary = false;
    f.state.provider = "profile";
    f.state.respond = async ({ url }) =>
        url.endsWith("translation-lookup")
            ? { matched: false }
            : { translation: "基础译文", provider: "openai" };
    f.select("unlistedword");
    await f.advance();
    assert.equal(last(f).kind, "missing");
    assert.equal(f.requests.length, 0);
    f.cards[0].controls.onMode("translate");
    await f.flush();
    assert.ok(f.requests.every((r) => r.body.mode !== "dictionary"));
    f.cards[0].learning.onRefresh();
    await f.flush();
    assert.equal(f.requests.at(-1).body.mode, "translate");
});

test("structured context is validated and failures preserve dictionary and prior context", async () => {
    const f = fixture();
    f.state.dictionary = { text: "银行；河岸", origin: "词典" };
    f.state.respond = async () => ({
        translation: "legacy fallback",
        contextMeaning: {
            pos: "N-COUNT",
            meaning: "河岸",
            explanation: "前文描述了河流。",
        },
    });
    f.select("bank");
    await f.advance();
    const card = f.cards[0];
    card.learning.context.onAction();
    await f.flush();
    assert.equal(card.learning.context.text, "n. [C] 河岸\n前文描述了河流。");
    assert.equal(card.learning.context.contextMeaning.pos, "n. [C]");
    f.state.respond = async () => ({
        translation: "raw provider result",
        contextMeaning: { meaning: "", explanation: 1 },
    });
    card.learning.context.onAction();
    await f.flush();
    assert.match(card.learning.context.error, /语境格式/);
    assert.equal(card.learning.context.contextMeaning.meaning, "河岸");
    assert.equal(last(f).text, "银行；河岸");
});

test("personal dictionary usage is separate from failure notices", async () => {
    const f = fixture();
    f.state.autoDictionary = true;
    f.state.respond = async () => ({ ...personalResult, saved: false });
    f.select("bank");
    await f.advance();
    assert.equal(last(f).usage, personalEntry.usage);
    assert.equal(last(f).notice, "本次释义未能保存到本地。");
});

test("cached AI dictionary keeps regeneration and context when switching tabs", async () => {
    const f = fixture();
    f.state.autoDictionary = true;
    f.state.respond = async ({ body }) =>
        body.mode === "dictionary"
            ? personalResult
            : body.mode === "context"
              ? { translation: "论文中指河岸。" }
              : { translation: "翻译结果", provider: "bing" };
    f.select("bank");
    await f.advance();
    const card = f.cards[0];
    assert.equal(last(f).aiGenerated, true);
    card.learning.context.onAction();
    await f.flush();
    card.controls.onMode("translate");
    await f.flush();
    const requests = f.requests.length;
    card.controls.onMode("lookup");
    await f.flush();
    assert.equal(f.requests.length, requests);
    assert.equal(card.learning.context.text, "论文中指河岸。");
    assert.equal(card.learning.refreshLabel, "重新生成");
    card.learning.onRefresh();
    await f.flush();
    assert.equal(f.requests.at(-1).body.mode, "dictionary");
    assert.equal(f.requests.at(-1).body.cachePolicy, "refresh");
});

test("cached edited results retain the context restriction", async () => {
    const f = fixture();
    f.state.dictionary = { text: "词典释义", origin: "词典" };
    f.state.respond = async () => memory;
    f.state.contextText = "The paper discusses learning.";
    f.select("learning");
    await f.advance();
    const card = f.cards[0];
    card.controls.onSubmit("bank");
    await f.flush();
    assert.equal(card.learning.context.actionLabel, undefined);
    card.controls.onMode("translate");
    await f.flush();
    card.controls.onMode("lookup");
    await f.flush();
    assert.equal(card.learning.context.actionLabel, undefined);
    assert.match(card.learning.context.error, /重新划选/);
});

test("stopping translation rebinds context and retry controls without accepting late results", async () => {
    const f = fixture();
    f.state.provider = "profile";
    let finish;
    f.state.respond = () =>
        new Promise((resolve) => {
            finish = resolve;
        });
    f.select("I am fine");
    await f.advance();
    const card = f.cards[0],
        count = f.requests.length;
    card.controls.onStop();
    await f.flush();
    assert.equal(
        f.requests.length,
        count,
        "stop never generates a new translation",
    );
    assert.equal(card.result.incomplete, true);
    assert.equal(card.learning.busy, false);
    assert.equal(card.learning.refreshLabel, "重试");
    finish(memory);
    await f.flush();
    assert.equal(
        card.result.incomplete,
        true,
        "late translation cannot replace stopped output",
    );
    f.state.respond = async ({ url, body }) =>
        url.endsWith("translation-lookup")
            ? { matched: false }
            : {
                  translation:
                      body.mode === "context" ? "当前语境" : "重试译文",
                  provider: "openai",
              };
    card.learning.context.onAction();
    await f.flush();
    assert.equal(card.learning.context.text, "当前语境");
    card.learning.onRefresh();
    await f.flush();
    assert.equal(card.result.text, "重试译文");
});

test("Codex selection forwards its independent profile and exposes actionable server errors", async () => {
    const f = fixture();
    f.state.provider = "profile";
    f.state.service = "codex";
    f.state.selectionApiKey = "gpt-6-luna";
    f.state.cliPath = "/opt/codex";
    f.state.reasoningEffort = "low";
    const bodies = [];
    const request = {
        post: async (_url, body) => {
            bodies.push(body);
            return {
                ok: false,
                data: {
                    code: "codex_auth_expired",
                    message: "Codex 登录已过期，请运行 codex login。",
                },
            };
        },
    };
    await assert.rejects(
        f.translateSelection(request, "paper", "sentence", 1, "context"),
        /Codex 登录已过期/,
    );
    assert.equal(bodies.length, 1);
    assert.equal(bodies[0].service, "codex");
    assert.deepEqual(bodies[0].llm_api, {
        service: "codex",
        model: "gpt-6-luna",
        cliPath: "/opt/codex",
        reasoningEffort: "low",
    });
});

test("unknown provider errors never display response text or credentials", async () => {
    const f = fixture();
    f.state.provider = "profile";
    f.state.service = "codex";
    const request = {
        post: async () => ({
            ok: false,
            data: {
                code: "codex_unknown",
                message: "InternalStackError api_key=private-secret",
            },
        }),
    };
    await assert.rejects(
        f.translateSelection(request, "paper", "text", 1, "context"),
        (error) => {
            assert.match(error.message, /暂未确定原因/);
            assert.doesNotMatch(error.message, /InternalStack|private-secret/);
            return true;
        },
    );
});

test("only generating Codex selection opts into server cancellation", async () => {
    const f = fixture();
    f.state.provider = "profile";
    f.state.service = "codex";
    const calls = [];
    const request = {
        post: async (url, body, _timeout, cancellation) => {
            calls.push({ url, body, cancellation });
            return {
                ok: true,
                data: url.endsWith("/selection-capabilities")
                    ? { selectionLearning: true }
                    : body.allowGenerate === false
                      ? { status: "miss" }
                      : { translation: "result" },
            };
        },
    };
    await f.translateSelection(request, "paper", "sentence", 1, "context");
    assert.deepEqual(calls.at(-1).cancellation, {
        cancelUrl: "http://localhost:8890/cancel-text",
    });
    await f.translateSelection(request, "paper", "word", 1, "context", {
        mode: "dictionary",
        allowGenerate: false,
    });
    assert.equal(calls.at(-1).cancellation, undefined);
    assert.equal(calls.at(-2).cancellation, undefined);
    f.state.service = "openai";
    await f.translateSelection(request, "paper", "sentence", 1, "context");
    assert.equal(calls.at(-1).cancellation, undefined);
    f.state.service = "codex";
    f.state.provider = "bing";
    await f.translateSelection(request, "paper", "sentence", 1, "context");
    assert.equal(calls.at(-1).cancellation, undefined);
});

test("Codex selection checks proxy capability and forwards the saved proxy", async () => {
    const f = fixture();
    f.state.provider = "profile";
    f.state.service = "codex";
    f.state.proxyMode = "manual";
    f.state.proxyUrl = "http://127.0.0.1:7897";
    let supported = false;
    const calls = [];
    const request = {
        post: async (url, body) => {
            calls.push({ url, body });
            return {
                ok: true,
                data: url.endsWith("/selection-capabilities")
                    ? { selectionLearning: true, codexProxy: supported }
                    : { translation: "译文" },
            };
        },
    };
    await assert.rejects(
        f.translateSelection(request, "paper", "sentence", 1, "context"),
        /代理.*升级/,
    );
    assert.equal(calls.length, 1);
    supported = true;
    await f.translateSelection(request, "paper", "sentence", 1, "context");
    assert.equal(calls.at(-1).body.llm_api.proxyMode, "manual");
    assert.equal(calls.at(-1).body.llm_api.proxyUrl, f.state.proxyUrl);
});

test("add to note saves the exact displayed translation once, without lookup or generation", async () => {
    const f = fixture();
    f.state.respond = async () => memory;
    f.select("Source paragraph");
    await f.advance();
    const view = f.cards[0],
        controls = view.controls;
    const counts = () => [
        f.requests.length,
        f.auxiliaryRequests.length,
        f.dictionaryCalls.length,
        f.state.contextReads,
    ];
    const before = counts();
    await controls.onAddToNote("wrong result");
    assert.equal(f.state.noteWrites.length, 0);
    let finish;
    f.state.writeNote = () =>
        new Promise((resolve) => {
            finish = resolve;
        });
    const saving = controls.onAddToNote(view.result.text);
    await controls.onAddToNote(view.result.text);
    assert.equal(controls.noteBusy, true);
    finish();
    await saving;
    await controls.onAddToNote(view.result.text);
    assert.deepEqual(f.state.noteWrites, [
        {
            itemID: 7,
            original: "Source paragraph",
            query: "Source paragraph",
            translation: "已有译文",
            position: { pageIndex: 4, rects: [1, 2, 3, 4] },
            pageLabel: "iv",
        },
    ]);
    assert.deepEqual(counts(), before);
    assert.equal(controls.savedTranslation, "已有译文");
    f.select("Another selected sentence.");
    await controls.onAddToNote("已有译文");
    assert.equal(f.state.noteWrites.length, 1);
});

test("write failure can be retried locally, stale and interrupted results cannot be saved", async () => {
    const f = fixture();
    f.state.respond = async () => memory;
    f.select("Source paragraph");
    await f.advance();
    const view = f.cards[0],
        { onAddToNote } = view.controls;
    f.state.writeNote = () => {
        throw Error("private selection text");
    };
    await onAddToNote(view.result.text);
    assert.equal(view.controls.noteBusy, false);
    assert.ok(view.notice.includes("未能写入笔记"));
    assert.deepEqual(
        f.logs.filter((e) => e === "selection_note_failed"),
        ["selection_note_failed"],
    );
    const before = f.requests.length;
    f.state.writeNote = undefined;
    await onAddToNote(view.result.text);
    assert.equal(view.controls.savedTranslation, view.result.text);
    assert.equal(f.requests.length, before);
    f.state.respond = async () => ({ ...memory, formattingIncomplete: true });
    f.select("Next source paragraph");
    await f.advance();
    // Formatting placeholders are part of a finished, already displayed result.
    await view.controls.onAddToNote(view.result.text);
    assert.equal(f.state.noteWrites.length, 3);
    view.controls.onStop();
    await f.flush();
    assert.equal(view.result.interrupted, true);
    await view.controls.onAddToNote(view.result.text);
    assert.equal(f.state.noteWrites.length, 3);
});

test("generated attachments use local source lookup even for an English word, an old output, or changed PDF", async () => {
    for (const binding of [
        null,
        { map: { outputHash: "sha256", paragraphs: {} } },
        { map: { outputHash: "changed" } },
    ]) {
        const f = fixture();
        f.state.sourceBinding = binding;
        f.select("learning");
        await f.advance();
        const result = f.cards[0].result;
        assert.equal(result.kind, "source");
        assert.deepEqual(f.requests, []);
        assert.deepEqual(f.dictionaryCalls, []);
        assert.deepEqual(f.auxiliaryRequests, []);
        if (binding?.map.outputHash === "sha256") {
            assert.deepEqual(result.candidates, ["The source paragraph."]);
            await result.openPage();
            assert.equal(f.state.openedSource, true);
        } else {
            assert.equal(result.openPage, undefined);
            assert.deepEqual(result.candidates, []);
        }
    }
});

test("reverse selection reuses the same sentence for inline highlighting, preview, and the jump without contacting a provider", async () => {
    for (const split of [undefined, [0, 0, 0, 0, 612]]) {
        const f = fixture();
        const para = "We introduce the network. Training took 3.5 days.";
        f.state.sourceParagraph = para;
        f.state.sourceBinding = {
            map: {
                outputHash: "sha256",
                split,
                paragraphs: {
                    2: [[para, "我们介绍该网络。训练耗时 3.5 天。"]],
                },
            },
        };
        f.select("训练耗时");
        await f.advance();
        const result = f.cards[0].result;
        assert.deepEqual(result.candidates, ["Training took 3.5 days."]);
        assert.equal(f.state.marked, split ? result.candidates[0] : undefined);
        await result.openPage();
        assert.equal(f.state.jumpText, result.candidates[0]);
        assert.deepEqual(
            [f.requests, f.auxiliaryRequests, f.dictionaryCalls],
            [[], [], []],
        );
    }
});
