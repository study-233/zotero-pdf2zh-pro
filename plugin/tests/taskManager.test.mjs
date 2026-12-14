import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import fs from "node:fs";
import test from "node:test";
import ts from "typescript";
import { URL } from "node:url";
globalThis.ensureEngine = async () => {};

const { File, crypto, TextEncoder } = globalThis;
import { noticeModules } from "./noticeFixture.mjs";
const notices = noticeModules()("./userNotice");

const compile = (name) =>
    "const recordDiagnostic = () => {};\n" +
    ts
        .transpileModule(
            fs.readFileSync(
                new URL(`../src/modules/${name}.ts`, import.meta.url),
                "utf8",
            ),
            {
                compilerOptions: {
                    module: ts.ModuleKind.ESNext,
                    target: ts.ScriptTarget.ES2022,
                },
            },
        )
        .outputText.replace(/^import[\s\S]*?;\r?\n/gm, "");
const moduleFrom = (source) =>
    import(
        `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`
    );
const { TaskEventStream } = await moduleFrom(compile("taskEventStream"));
const { canDownloadTaskResult } = await moduleFrom(
    compile("zoteroTaskImporter"),
);
let sequence = 0;
const managers = [];
test.afterEach(() => {
    for (const manager of managers.splice(0)) manager.stop();
});
const serverUrl = "http://localhost:8890";
const deferred = () => {
    let resolve;
    const promise = new Promise((done) => {
        resolve = done;
    });
    return { promise, resolve };
};
const snapshot = (changes = {}) => ({
    taskId: "one",
    fileName: "paper.pdf",
    service: "openai",
    outputModes: ["dual"],
    status: "running",
    attempt: 1,
    resultFiles: {},
    stage: null,
    stageCurrent: 0,
    stageTotal: 0,
    stageProgress: 0,
    overallProgress: 0,
    error: null,
    canCancel: true,
    cancelRequested: false,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...changes,
});
const local = (changes = {}) => ({
    ...snapshot(),
    itemID: 7,
    serverUrl,
    source: "local",
    importState: "pending",
    ...changes,
});

const versioned = (revision, changes = {}) =>
    snapshot({ serverInstanceId: "server-a", revision, ...changes });
const taskEvent = (task) => ({
    type: "task",
    task,
    serverInstanceId: task.serverInstanceId,
    revision: task.revision,
});
const taskList = (revision, tasks, serverInstanceId = "server-a") => ({
    serverInstanceId,
    revision,
    tasks,
});
const qualitySummary = (changes = {}) => ({
    selected: 10,
    checked: 6,
    passed: 4,
    corrected: 1,
    unchecked: 4,
    failed: 1,
    notSelected: 30,
    requestsUsed: 8,
    requestLimit: 8,
    paragraphLimit: 20,
    ...changes,
});

async function fixture(saved = [], submissionBindings) {
    const prefs = new Map([
        ["extensions.test.taskBindings", JSON.stringify(saved)],
        ["extensions.test.submissionBindings", submissionBindings],
    ]);
    const writes = [];
    const sources = [];
    const imports = [];
    globalThis.EventSource = class {
        constructor(url) {
            this.url = url;
            sources.push(this);
        }
        close() {
            this.closed = true;
        }
    };
    const dialog = {
        addEventListener() {},
        focus() {},
        closed: false,
        close() {
            this.closed = true;
        },
    };
    globalThis.Zotero = {
        Prefs: {
            get: (key) => prefs.get(key),
            set: (key, value) => {
                prefs.set(key, value);
                if (key === "extensions.test.taskBindings")
                    writes.push(JSON.parse(value));
            },
        },
        Promise: { defer: () => ({}) },
        getMainWindow: () => ({
            openDialog: () => dialog,
            crypto: globalThis.crypto,
        }),
    };
    globalThis.ztoolkit = { log() {} };
    const client = {
        listTasks: async () => ({ tasks: [] }),
        createTask: async () => snapshot(),
    };
    globalThis.__taskManagerTests = {
        ...notices,
        runNoticeAction() {},
        config: { prefsPrefix: "extensions.test", addonRef: "test" },
        getString: (s, options) =>
            s + (options ? JSON.stringify(options.args) : ""),
        getPref: (key) => (key === "new_serverip" ? serverUrl : false),
        resolveSelectedGlossaryPacks: async () => [],
        PDF2zhHelperFactory: {
            prepareFileData: async () => ({}),
            buildTaskRequestBody: () => ({}),
            isTrue: () => false,
        },
        ServerTaskClient: client,
        TaskEventStream,
        canDownloadTaskResult,
        ZoteroTaskImporter: class {
            async importTaskOutputs(id) {
                imports.push(id);
            }
        },
    };
    const { PDF2zhTaskManager: manager } = await moduleFrom(
        "const {config,getString,getPref,PDF2zhHelperFactory,ServerTaskClient,TaskEventStream,ZoteroTaskImporter,canDownloadTaskResult,renderNotice,errorNotice,NoticeError,runNoticeAction} = globalThis.__taskManagerTests;\n" +
            "const resolveSelectedGlossaryPacks=(...args)=>globalThis.__taskManagerTests.resolveSelectedGlossaryPacks(...args);\n" +
            compile("pdf2zhTaskManager") +
            `\n//# sourceURL=taskManager-fixture-${sequence++}.js`,
    );
    managers.push(manager);
    return { manager, prefs, writes, sources, client, imports };
}

test("blocked task store preserves local bindings and exposes a stable recovery notice", async () => {
    const { manager, client } = await fixture([local()]);
    manager.loadLocalTasks();
    const before = JSON.stringify(manager.getTasks());
    let notifications = 0;
    manager.onTasksChanged(() => notifications++);
    client.listTasks = async () => {
        throw Object.assign(new Error("blocked"), {
            code: "task_store_unavailable",
        });
    };
    await manager.refreshTasks();
    const once = notifications;
    await manager.refreshTasks();
    assert.equal(JSON.stringify(manager.getTasks()), before);
    assert.equal(
        manager.taskStoreErrors.get(serverUrl).text,
        "notice-error-task-store",
    );
    assert.equal(
        notifications,
        once,
        "repeated failures do not repeatedly announce the same error",
    );
    client.listTasks = async () => ({ tasks: [snapshot()] });
    await manager.refreshTasks();
    assert.equal(manager.taskStoreErrors.size, 0);
    assert.equal(manager.getTasks().length, 1);
});

test("uncertain submissions retain their ID across plugin restart without storing content or credentials", async () => {
    const first = await fixture();
    let firstBody;
    globalThis.__taskManagerTests.PDF2zhHelperFactory.buildTaskRequestBody =
        () => ({
            fileContent: "private-pdf",
            llm_api: { apiKey: "private-key" },
        });
    first.client.createTask = async (_url, body) => {
        firstBody = body;
        throw new Error("lost response");
    };
    await assert.rejects(
        first.manager.submitTask(
            { id: 7, key: "ITEM7", libraryID: 1 },
            { serverUrl },
        ),
        /lost response/,
    );
    const saved = first.prefs.get("extensions.test.submissionBindings");
    assert.doesNotMatch(saved, /private-pdf|private-key/);
    first.manager.stop();
    const next = await fixture([], saved);
    globalThis.__taskManagerTests.PDF2zhHelperFactory.buildTaskRequestBody =
        () => ({
            fileContent: "private-pdf",
            llm_api: { apiKey: "private-key" },
        });
    next.client.createTask = async (_url, body) => {
        assert.equal(body.requestId, firstBody.requestId);
        assert.equal(body.dedupScope, firstBody.dedupScope);
        return snapshot();
    };
    await next.manager.submitTask(
        { id: 7, key: "ITEM7", libraryID: 1 },
        { serverUrl },
    );
    assert.deepEqual(
        JSON.parse(next.prefs.get("extensions.test.submissionBindings"))
            .pending,
        {},
    );
    assert.equal(next.manager.getTasks()[0].itemID, 7);
});

test("overlapping submissions share an installation identity and retain other pending IDs", async () => {
    const { manager, client, prefs } = await fixture();
    const bodies = [];
    const ready = deferred();
    const accepted = deferred();
    client.createTask = async (_url, body) => {
        bodies.push(body);
        if (bodies.length === 3) ready.resolve();
        await accepted.promise;
        if (body.dedupScope.endsWith(":8")) throw new Error("lost response");
        return snapshot();
    };
    const submissions = Promise.allSettled([
        manager.submitTask({ id: 7 }, { serverUrl }),
        manager.submitTask({ id: 7 }, { serverUrl }),
        manager.submitTask({ id: 8 }, { serverUrl }),
    ]);
    await ready.promise;
    const same = bodies.filter((body) => body.dedupScope.endsWith(":7"));
    assert.equal(same[0].requestId, same[1].requestId);
    assert.equal(
        new Set(bodies.map((body) => body.dedupScope.split(":")[0])).size,
        1,
    );
    assert.equal(
        Object.keys(
            JSON.parse(prefs.get("extensions.test.submissionBindings")).pending,
        ).length,
        2,
    );
    accepted.resolve();
    const outcomes = await submissions;
    assert.equal(outcomes.filter((row) => row.status === "rejected").length, 1);
    assert.deepEqual(
        Object.values(
            JSON.parse(prefs.get("extensions.test.submissionBindings")).pending,
        ),
        [bodies.find((body) => body.dedupScope.endsWith(":8")).requestId],
    );
});

test("a definitive submission conflict allows a fresh manual submission", async () => {
    const { manager, client } = await fixture();
    let rejectedId;
    client.createTask = async (_url, body) => {
        rejectedId = body.requestId;
        throw Object.assign(new Error("original task deleted"), {
            submissionConflict: true,
        });
    };
    await assert.rejects(
        manager.submitTask({ id: 7 }, { serverUrl }),
        /deleted/,
    );
    client.createTask = async (_url, body) => {
        assert.notEqual(body.requestId, rejectedId);
        return snapshot();
    };
    await manager.submitTask({ id: 7 }, { serverUrl });
});

test("resume queue preserves enqueue order and skips user cancellations", async () => {
    const { manager, client } = await fixture([
        local({
            taskId: "second",
            createdAt: "2026-01-02",
            status: "paused",
            canResume: true,
            recoveryState: "queued",
        }),
        local({
            taskId: "first",
            createdAt: "2026-01-01",
            status: "incomplete",
            canResume: true,
            recoveryState: "interrupted",
        }),
        local({ taskId: "cancelled", status: "cancelled", canResume: false }),
    ]);
    manager.openWindow();
    const calls = [];
    client.resumeTask = async (_url, id) => {
        calls.push(id);
        return snapshot({
            taskId: id,
            status: "queued",
            canResume: false,
            updatedAt: "2026-01-03",
        });
    };
    await manager.resumeTasks();
    await manager.resumeTasks();
    assert.deepEqual(calls, ["first", "second"]);
});

test("same-revision polling refreshes queue timing without rolling back task state", async () => {
    const timing = {
        queueSeconds: 2,
        executionSeconds: 0,
        totalSeconds: 2,
        complete: true,
    };
    const { manager, client } = await fixture([
        local({ ...versioned(1), status: "queued", timing }),
    ]);
    client.listTasks = async () =>
        taskList(1, [
            versioned(1, {
                status: "queued",
                timing: { ...timing, queueSeconds: 9, totalSeconds: 9 },
            }),
        ]);
    await manager.refreshTasks();
    assert.equal(manager.getTasks()[0].timing.queueSeconds, 9);
    assert.equal(manager.getTasks()[0].revision, 1);
    assert.equal(manager.getTasks()[0].itemID, 7);
});

test("silent active streams reconnect and ignore late events from the old source", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 0 });
    const { manager, sources } = await fixture([local()]);
    manager.openWindow();
    // Avoid HTTP reconciliation here to isolate the event watchdog.
    const stream = manager.eventStream;
    stream.setState(serverUrl, "open");
    stream.sync(new Set([serverUrl]), new Set([serverUrl]));
    t.mock.timers.tick(30_000);
    manager.ensureEventStreams();
    assert.equal(sources.length, 2);
    assert.equal(sources[0].closed, true);
    sources[0].onmessage({ data: JSON.stringify(taskEvent(versioned(99))) });
    sources[1].onmessage({ data: JSON.stringify(taskEvent(versioned(2))) });
    assert.equal(manager.getTasks()[0].revision, 2);
});

test("live messages renew the watchdog and idle open streams are not recycled", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 0 });
    const { manager, sources } = await fixture([local()]);
    manager.openWindow();
    manager.eventStream.setState(serverUrl, "open");
    manager.ensureEventStreams();
    t.mock.timers.tick(25_000);
    sources[0].onmessage({ data: JSON.stringify(taskEvent(versioned(1))) });
    t.mock.timers.tick(25_000);
    manager.ensureEventStreams();
    assert.equal(sources.length, 1);
    sources[0].onmessage({
        data: JSON.stringify(taskEvent(versioned(2, { status: "completed" }))),
    });
    manager.ensureEventStreams();
    t.mock.timers.tick(300_000);
    manager.ensureEventStreams();
    assert.equal(sources.length, 1);
});

test("stuck connecting and repeated error streams are replaced without a reconnect storm", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 0 });
    const { manager, sources } = await fixture();
    manager.openWindow();
    t.mock.timers.tick(30_000);
    manager.ensureEventStreams();
    assert.equal(sources.length, 2);
    for (let i = 0; i < 5; i++) {
        sources[1].onerror();
        t.mock.timers.tick(5000);
        manager.ensureEventStreams();
    }
    assert.equal(sources.length, 2);
    t.mock.timers.tick(5000);
    manager.ensureEventStreams();
    assert.equal(sources.length, 3);
    assert.equal(sources[1].closed, true);
});

test("fallback polling advances a frozen task and imports completion without any SSE", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
    const { manager, client, sources, imports } = await fixture([local()]);
    let latest = versioned(1);
    let calls = 0;
    client.listTasks = async () => {
        calls++;
        return taskList(latest.revision, [latest]);
    };
    await manager.start();
    await manager.start();
    const before = calls;
    latest = versioned(2, { overallProgress: 82.5 });
    t.mock.timers.tick(5000);
    await manager.pollPromise;
    assert.equal(calls, before + 1, "repeated start must not duplicate timers");
    assert.equal(manager.getTasks()[0].overallProgress, 82.5);
    latest = versioned(3, { status: "completed", overallProgress: 100 });
    t.mock.timers.tick(5000);
    await manager.pollPromise;
    assert.deepEqual(imports, ["one"]);
    manager.stop();
    const stoppedCalls = calls;
    t.mock.timers.tick(60_000);
    manager.closeWindow();
    await manager.refreshTasks();
    assert.equal(calls, stoppedCalls);
    assert.ok(sources.every((source) => source.closed));
});

test("fallback skips overlapping requests and resumes after a failed request", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
    const { manager, client } = await fixture([local()]);
    let calls = 0;
    client.listTasks = async () => {
        calls++;
        throw new Error("offline");
    };
    await manager.start();
    t.mock.timers.tick(5000);
    await manager.pollPromise;
    assert.equal(calls, 2);
    const response = deferred();
    client.listTasks = () => {
        calls++;
        return response.promise;
    };
    t.mock.timers.tick(5000);
    t.mock.timers.tick(5000);
    assert.equal(calls, 3);
    response.resolve(taskList(1, [versioned(1)]));
    await manager.pollPromise;
    assert.equal(
        calls,
        3,
        "timer must not queue a redundant follow-up request",
    );
    t.mock.timers.tick(5000);
    await manager.pollPromise;
    assert.equal(calls, 4);
});

test("fallback works when EventSource is unavailable or its constructor throws", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
    for (const constructor of [
        undefined,
        class {
            constructor() {
                throw new Error("unavailable");
            }
        },
    ]) {
        const { manager, client } = await fixture([local()]);
        globalThis.EventSource = constructor;
        let revision = 0;
        client.listTasks = async () =>
            taskList(++revision, [versioned(revision)]);
        await manager.start();
        t.mock.timers.tick(5000);
        await manager.pollPromise;
        assert.equal(manager.getTasks()[0].revision, 2);
        manager.stop();
    }
});

test("processWorker resolves pack versions once before submitting the whole batch", async () => {
    const { manager } = await fixture();
    const deps = globalThis.__taskManagerTests;
    const selected = [{ id: 1 }, { id: 2 }];
    const captured = [];
    let resolves = 0;
    let currentVersion = "old";
    deps.resolveSelectedGlossaryPacks = async () => {
        resolves++;
        return [
            { id: "medicine", version: currentVersion, sha256: "a".repeat(64) },
        ];
    };
    deps.PDF2zhHelperFactory.getServerConfig = () => ({
        serverUrl: `${serverUrl}/`,
        apiConfig: {},
        sourceLang: "en",
        targetLang: "zh-CN",
        outputModes: ["dual"],
        glossaryEntries: [{ source: "lung", target: "肺", tgt_lng: "" }],
    });
    globalThis.ztoolkit = {
        log() {},
        getGlobal: () => ({ getSelectedItems: () => selected }),
        ProgressWindow: class {
            createLine() {
                return this;
            }
            show() {}
            changeLine() {}
            close() {}
        },
    };
    manager.openWindow = () => {};
    manager.refreshTasks = async () => {};
    manager.submitTask = async (_item, config) => {
        captured.push(globalThis.structuredClone(config));
        currentVersion = "new";
    };
    await manager.processWorker();
    assert.equal(resolves, 1);
    assert.equal(captured.length, 2);
    assert.deepEqual(captured[0], captured[1]);
    assert.equal(captured[1].glossaryPacks[0].version, "old");
    assert.equal(captured[1].serverUrl, `${serverUrl}/`);
});

test("opening the task window restores bindings before stream state callbacks", async () => {
    const saved = local({
        importState: "importing",
        importedOutputs: ["1:mono"],
    });
    const { manager, writes, sources } = await fixture([saved]);
    manager.openWindow();
    assert.equal(manager.getTasks()[0]?.itemID, 7);
    assert.equal(manager.getTasks()[0]?.importState, "pending");
    assert.deepEqual(manager.getTasks()[0]?.importedOutputs, ["1:mono"]);
    assert.equal(sources.length, 1);
    sources[0].onerror();
    assert.deepEqual(writes, [], "connection state must not persist bindings");
});

test("bindings cannot be saved before they have been loaded", async () => {
    const { manager, writes } = await fixture([local()]);
    manager.saveLocalTasks();
    assert.deepEqual(writes, []);
});

test("a delayed list cannot erase a newly submitted task or its attachment binding", async () => {
    const { manager, client } = await fixture();
    const response = deferred();
    client.listTasks = () => response.promise;
    const refresh = manager.refreshTasks();
    await manager.submitTask({ id: 7 }, { serverUrl });
    response.resolve({ tasks: [] });
    await refresh;
    assert.equal(manager.getTasks()[0]?.itemID, 7);
    manager.handleServerTaskEvent(serverUrl, {
        type: "task",
        task: snapshot({
            status: "completed",
            updatedAt: "2026-01-01T00:01:00Z",
        }),
    });
    assert.equal(manager.getTasks()[0]?.source, "local");
    assert.equal(manager.getTasks()[0]?.itemID, 7);
});

test("a list cannot resurrect a task deleted while the request was pending", async () => {
    const { manager, client } = await fixture([local()]);
    const response = deferred();
    client.listTasks = () => response.promise;
    const refresh = manager.refreshTasks();
    manager.handleServerTaskEvent(serverUrl, {
        type: "deleted",
        taskId: "one",
    });
    response.resolve({ tasks: [snapshot()] });
    await refresh;
    assert.deepEqual(manager.getTasks(), []);
});

test("older attempts and older snapshots cannot roll back tasks or import checkpoints", async () => {
    const { manager } = await fixture([
        local({
            attempt: 2,
            status: "completed",
            importState: "imported",
            importedOutputs: ["2:dual"],
            updatedAt: "2026-01-01T00:02:00Z",
        }),
    ]);
    manager.openWindow();
    for (const stale of [
        snapshot({ status: "failed" }),
        snapshot({ attempt: 2 }),
    ]) {
        manager.handleServerTaskEvent(serverUrl, { type: "task", task: stale });
    }
    const task = manager.getTasks()[0];
    assert.equal(task.attempt, 2);
    assert.equal(task.status, "completed");
    assert.equal(task.importState, "imported");
    assert.deepEqual(task.importedOutputs, ["2:dual"]);
});

test("a delayed creation response still attaches a local binding to a newer completion", async () => {
    const { manager, client } = await fixture();
    const response = deferred();
    client.createTask = () => response.promise;
    const submission = manager.submitTask(
        { id: 7 },
        {
            serverUrl,
            sourceLang: "en",
            targetLang: "ja",
            apiConfig: { model: "task-model" },
        },
    );
    await Promise.resolve();
    manager.handleServerTaskEvent(serverUrl, {
        type: "task",
        task: snapshot({
            status: "completed",
            updatedAt: "2026-01-01T00:02:00Z",
        }),
    });
    response.resolve(snapshot());
    await submission;
    const task = manager.getTasks()[0];
    assert.equal(task.status, "completed");
    assert.equal(task.itemID, 7);
    assert.equal(task.sourceLang, "en");
    assert.equal(task.targetLang, "ja");
    assert.equal(task.model, "task-model");
    assert.equal(task.importState, "pending");
});

test("versions are compared per task, preserving out-of-order events for different tasks", async () => {
    const { manager } = await fixture();
    manager.openWindow();
    manager.handleServerTaskEvent(
        serverUrl,
        taskEvent(versioned(10, { status: "completed" })),
    );
    manager.handleServerTaskEvent(
        serverUrl,
        taskEvent(versioned(2, { taskId: "two" })),
    );
    manager.handleServerTaskEvent(
        serverUrl,
        taskEvent(versioned(9, { status: "running" })),
    );
    assert.equal(manager.tasks.get("one").status, "completed");
    assert.equal(manager.tasks.get("two").revision, 2);
});

test("a versioned list accepts legacy rows without trusting a placeholder revision", async () => {
    const { manager, client } = await fixture([local()]);
    const legacy = { serverInstanceId: "" };
    client.listTasks = async () =>
        taskList(1, [versioned(0, { ...legacy, status: "failed" })]);
    await manager.refreshTasks();
    assert.equal(manager.getTasks()[0].status, "failed");
    client.listTasks = async () =>
        taskList(2, [versioned(0, { ...legacy, status: "queued" })]);
    await manager.refreshTasks();
    assert.equal(manager.getTasks()[0].status, "queued");
    assert.equal(manager.getTasks()[0].itemID, 7);
    client.listTasks = async () =>
        taskList(3, [versioned(3, { serverInstanceId: "server-b" })]);
    await manager.refreshTasks();
    assert.equal(manager.getTasks()[0].status, "queued");
    assert.equal(manager.syncState(serverUrl).watermark, 2);
});

test("a versioned list preserves a newer task and removes absent states covered by its watermark", async () => {
    const { manager, client } = await fixture();
    manager.openWindow();
    manager.handleServerTaskEvent(serverUrl, taskEvent(versioned(1)));
    const response = deferred();
    client.listTasks = () => response.promise;
    const refresh = manager.refreshTasks();
    manager.handleServerTaskEvent(serverUrl, taskEvent(versioned(2)));
    manager.handleServerTaskEvent(
        serverUrl,
        taskEvent(versioned(4, { taskId: "new" })),
    );
    response.resolve(taskList(3, []));
    await refresh;
    assert.equal(manager.tasks.has("one"), false);
    assert.equal(manager.tasks.has("new"), true);
});

test("deletion versions and reconciled watermarks prevent stale resurrection", async () => {
    const { manager, client } = await fixture([local()]);
    manager.openWindow();
    manager.handleServerTaskEvent(serverUrl, taskEvent(versioned(10)));
    const response = deferred();
    client.listTasks = () => response.promise;
    const refresh = manager.refreshTasks();
    manager.handleServerTaskEvent(serverUrl, {
        type: "deleted",
        taskId: "one",
        serverInstanceId: "server-a",
        revision: 11,
    });
    response.resolve(taskList(10, [versioned(10)]));
    await refresh;
    manager.handleServerTaskEvent(serverUrl, taskEvent(versioned(10)));
    assert.equal(manager.tasks.has("one"), false);
    client.listTasks = async () => taskList(12, []);
    await manager.refreshTasks();
    assert.equal(manager.syncState(serverUrl).deleted.size, 0);
    manager.handleServerTaskEvent(serverUrl, taskEvent(versioned(10)));
    assert.equal(manager.tasks.has("one"), false);
});

test("every stream open reconciles completion and preserves import checkpoints", async () => {
    const { manager, client, sources, imports } = await fixture([local()]);
    let calls = 0;
    client.listTasks = async () => {
        calls += 1;
        return taskList(calls, [versioned(calls, { status: "completed" })]);
    };
    manager.openWindow();
    sources[0].onopen();
    await manager.pollPromise;
    assert.equal(calls, 1);
    assert.deepEqual(imports, ["one"]);
    manager.updateLocalTask("one", {
        importState: "imported",
        importedOutputs: ["1:dual"],
    });
    sources[0].onerror();
    sources[0].onopen();
    await manager.pollPromise;
    assert.equal(calls, 2);
    assert.equal(manager.tasks.get("one").itemID, 7);
    assert.deepEqual(imports, ["one"]);
    assert.deepEqual(manager.tasks.get("one").importedOutputs, ["1:dual"]);
});

test("a restart retires old responses without losing Zotero bindings", async () => {
    const { manager, client } = await fixture([local()]);
    manager.openWindow();
    manager.handleServerTaskEvent(serverUrl, taskEvent(versioned(10)));
    const response = deferred();
    let calls = 0;
    const restarted = versioned(1, {
        serverInstanceId: "server-b",
        status: "incomplete",
    });
    client.listTasks = () =>
        ++calls === 1
            ? response.promise
            : Promise.resolve(taskList(1, [restarted], "server-b"));
    const refresh = manager.refreshTasks();
    manager.handleServerTaskEvent(serverUrl, taskEvent(restarted));
    response.resolve(taskList(12, [versioned(12, { status: "completed" })]));
    await refresh;
    manager.handleServerTaskEvent(
        serverUrl,
        taskEvent(versioned(99, { status: "completed" })),
    );
    assert.equal(calls, 2);
    assert.equal(manager.tasks.get("one").serverInstanceId, "server-b");
    assert.equal(manager.tasks.get("one").status, "incomplete");
    assert.equal(manager.tasks.get("one").itemID, 7);
});

test("resync reconciles the full list, including more than 128 historical tasks", async () => {
    const { manager, client } = await fixture();
    manager.openWindow();
    client.listTasks = async () =>
        taskList(
            130,
            Array.from({ length: 130 }, (_, i) =>
                versioned(i + 1, { taskId: `task-${i}` }),
            ),
        );
    manager.handleServerTaskEvent(serverUrl, {
        type: "resync",
        serverInstanceId: "server-a",
        revision: 130,
    });
    await manager.pollPromise;
    assert.equal(manager.getTasks().length, 130);
});

test("events from a closed EventSource cannot mutate a replacement subscription", async () => {
    const { manager, sources } = await fixture();
    manager.openWindow();
    const old = sources[0];
    manager.eventStream.sync(new Set());
    manager.eventStream.sync(new Set([serverUrl]));
    old.onmessage({ data: JSON.stringify(taskEvent(versioned(99))) });
    assert.equal(manager.getTasks().length, 0);
    sources[1].onmessage({ data: JSON.stringify(taskEvent(versioned(1))) });
    assert.equal(manager.getTasks()[0].revision, 1);
});

test("a damaged list or event cannot replace a valid local attachment binding", async () => {
    const { manager, sources, client, writes } = await fixture([local()]);
    manager.openWindow();
    client.listTasks = async () =>
        taskList(2, [
            versioned(1, { status: "failed" }),
            versioned(2, { taskId: "two", outputModes: null }),
        ]);
    await manager.refreshTasks();
    for (const message of [
        null,
        { type: "unknown", serverInstanceId: "bad" },
        taskEvent(versioned(3, { status: "bad" })),
        taskEvent(versioned(4, { outputModes: ["invalid"] })),
    ])
        sources[0].onmessage({ data: JSON.stringify(message) });
    assert.equal(writes.length, 0);
    assert.equal(manager.tasks.size, 1);
    assert.equal(manager.tasks.get("one").status, "running");
    sources[0].onmessage({
        data: JSON.stringify(taskEvent(versioned(1, { status: "failed" }))),
    });
    assert.equal(manager.tasks.get("one").status, "failed");
    assert.equal(writes.at(-1)[0].itemID, 7);
});

test("a failed stream constructor is visible, retried on the watchdog and forgotten after close", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 0 });
    const { manager, sources } = await fixture();
    const Constructor = globalThis.EventSource;
    let attempts = 0;
    globalThis.EventSource = class {
        constructor() {
            attempts++;
            throw new Error("offline");
        }
    };
    manager.openWindow();
    manager.ensureEventStreams();
    assert.equal(attempts, 1);
    assert.deepEqual(manager.getEventStreamState(), {
        total: 1,
        connected: 0,
        hasErrors: true,
    });
    globalThis.EventSource = Constructor;
    t.mock.timers.tick(30_000);
    manager.ensureEventStreams();
    assert.equal(sources.length, 1);
    manager.stop();
    assert.deepEqual(manager.getEventStreamState(), {
        total: 0,
        connected: 0,
        hasErrors: false,
    });
});

test("a late action response from an initially unknown old instance cannot retire a new one", async () => {
    for (const action of [
        "cancelTask",
        "retryTask",
        "repairTask",
        "deleteTask",
    ]) {
        const { manager, client } = await fixture([
            local({ ...versioned(10), status: "failed" }),
        ]);
        manager.openWindow();
        const response = deferred();
        client[action] = () => response.promise;
        const pending = manager[action]("one");
        const restarted = versioned(1, {
            serverInstanceId: "server-b",
            status: "incomplete",
        });
        manager.handleServerTaskEvent(serverUrl, taskEvent(restarted));
        response.resolve(
            action === "deleteTask"
                ? {
                      type: "deleted",
                      taskId: "one",
                      serverInstanceId: "server-a",
                      revision: 11,
                  }
                : versioned(11),
        );
        await pending;
        assert.equal(
            manager.syncState(serverUrl).instanceId,
            "server-b",
            action,
        );
        assert.equal(manager.tasks.get("one").status, "incomplete", action);
    }
});

test("a retired creation response binds the restored task without replacing its state", async () => {
    const { manager, client } = await fixture();
    manager.openWindow();
    const response = deferred();
    const started = deferred();
    client.createTask = () => {
        started.resolve();
        return response.promise;
    };
    const submission = manager.submitTask(
        { id: 7 },
        {
            serverUrl,
            sourceLang: "en",
            targetLang: "ja",
            apiConfig: { model: "task-model" },
        },
    );
    await started.promise;
    manager.handleServerTaskEvent(serverUrl, taskEvent(versioned(1)));
    manager.handleServerTaskEvent(
        serverUrl,
        taskEvent(
            versioned(1, {
                serverInstanceId: "server-b",
                status: "incomplete",
            }),
        ),
    );
    response.resolve(versioned(1));
    await submission;
    assert.equal(manager.tasks.get("one").serverInstanceId, "server-b");
    assert.equal(manager.tasks.get("one").status, "incomplete");
    assert.equal(manager.tasks.get("one").itemID, 7);
    assert.equal(manager.tasks.get("one").sourceLang, "en");
    assert.equal(manager.tasks.get("one").targetLang, "ja");
    assert.equal(manager.tasks.get("one").model, "task-model");
    assert.equal(manager.tasks.get("one").importState, "pending");
});

test("HTTP and SSE quality summaries survive persistence without import state changes", async () => {
    const { manager, client, sources, writes } = await fixture([local()]);
    manager.openWindow();
    const initial = qualitySummary();
    client.listTasks = async () =>
        taskList(1, [versioned(1, { qualitySummary: initial })]);
    await manager.refreshTasks();
    assert.deepEqual(manager.getTasks()[0].qualitySummary, initial);
    assert.deepEqual(writes.at(-1)[0].qualitySummary, initial);
    const beforeQualityChange = writes.length;
    const updated = qualitySummary({ checked: 7, corrected: 2, unchecked: 3 });
    sources[0].onmessage({
        data: JSON.stringify(
            taskEvent(versioned(2, { qualitySummary: updated })),
        ),
    });
    assert.deepEqual(manager.getTasks()[0].qualitySummary, updated);
    assert.equal(writes.length, beforeQualityChange + 1);
    assert.deepEqual(writes.at(-1)[0].qualitySummary, updated);
    const restored = await fixture(writes.at(-1));
    restored.manager.openWindow();
    assert.deepEqual(restored.manager.getTasks()[0].qualitySummary, updated);
});

test("a new attempt or null summary clears previous quality conclusions", async () => {
    for (const incoming of [undefined, null]) {
        const { manager, sources, writes } = await fixture([
            local({ qualitySummary: qualitySummary(), ...versioned(1) }),
        ]);
        manager.openWindow();
        sources[0].onmessage({
            data: JSON.stringify(
                taskEvent(
                    versioned(2, {
                        attempt: 2,
                        qualitySummary: incoming,
                    }),
                ),
            ),
        });
        assert.equal(manager.getTasks()[0].qualitySummary, incoming);
        assert.equal(writes.at(-1)[0].qualitySummary, incoming);
    }
});

test("quality review uncertainty retains completed PDF import while confirmed failures stay incomplete", async () => {
    for (const [status, summary, shouldImport] of [
        [
            "completed",
            qualitySummary({
                checked: 0,
                passed: 0,
                corrected: 0,
                failed: 0,
                unchecked: 10,
            }),
            true,
        ],
        ["incomplete", qualitySummary(), false],
    ]) {
        const { manager, sources, imports } = await fixture([local()]);
        manager.openWindow();
        sources[0].onmessage({
            data: JSON.stringify(
                taskEvent(
                    versioned(1, {
                        status,
                        qualitySummary: summary,
                        resultFiles: { dual: "paper-dual.pdf" },
                    }),
                ),
            ),
        });
        assert.equal(manager.getTasks()[0].status, status);
        assert.deepEqual(imports, shouldImport ? ["one"] : []);
    }
});

test("extended metrics keep grouped diagnostics and timings through HTTP, SSE and saved bindings", async () => {
    const { manager, client, sources, writes } = await fixture([local()]);
    const metrics = {
        requests: {
            attempts: 3,
            byKind: {
                translation: {
                    attempts: 1,
                    statusCodes: { 200: 1 },
                    batchSizes: { 4: 1 },
                },
                review: {
                    attempts: 1,
                    protocols: { responses: 1 },
                    finishReasons: { stop: 1 },
                    visibleOutputChars: 20,
                },
                initialization: { attempts: 1, errorTypes: {} },
            },
        },
        tokens: {
            input: 100,
            output: 40,
            total: 140,
            reasoning: 20,
            reasoningAvailability: "partial",
            byKind: {
                review: { input: 50, output: 20, total: 70, reasoning: null },
            },
        },
        stageDurations: { "Translate Paragraphs": 1.5, "Semantic Review": 0.8 },
    };
    manager.openWindow();
    client.listTasks = async () => taskList(1, [versioned(1, { metrics })]);
    await manager.refreshTasks();
    assert.deepEqual(manager.getTasks()[0].metrics, metrics);
    const updated = {
        ...metrics,
        stageDurations: { ...metrics.stageDurations, "PDF Creation": 2 },
    };
    sources[0].onmessage({
        data: JSON.stringify(taskEvent(versioned(2, { metrics: updated }))),
    });
    assert.deepEqual(manager.getTasks()[0].metrics, updated);
    manager.updateLocalTask("one", { importState: "imported" });
    assert.deepEqual(writes.at(-1)[0].metrics, updated);
    const restored = await fixture(writes.at(-1));
    restored.manager.openWindow();
    assert.deepEqual(restored.manager.getTasks()[0].metrics, updated);
});

test("restart and refresh import available partial results without starting a repair", async () => {
    const partial = local({
        status: "incomplete",
        canDownloadResult: true,
        resultFiles: { dual: "partial.pdf" },
        translationSummary: { failed: 6, pending: 0 },
        importState: "importing",
    });
    const { manager, client, imports } = await fixture([partial]);
    client.listTasks = async () => ({
        tasks: [{ ...partial, importState: undefined }],
    });
    client.repairTask = () => {
        throw new Error("must not translate");
    };
    await manager.start();
    assert.equal(manager.getTasks()[0].importState, "pending");
    assert.deepEqual(imports, ["one"]);
    manager.updateLocalTask("one", { importState: "failed" });
    await manager.retryTask("one");
    assert.deepEqual(imports, ["one", "one"]);
    assert.equal(manager.getTasks()[0].status, "incomplete");
});

test("a stale import retry cannot turn into a paid repair", async () => {
    const { manager, client, imports } = await fixture([
        local({
            status: "incomplete",
            canDownloadResult: true,
            resultFiles: { dual: "partial.pdf" },
            importState: "failed",
        }),
    ]);
    manager.loadLocalTasks();
    let repairs = 0;
    client.repairTask = async () => {
        repairs++;
    };
    await manager.retryTask("one", true);
    assert.deepEqual(imports, ["one"]);
    for (const importState of ["pending", "importing"]) {
        manager.updateLocalTask("one", { importState });
        await manager.retryFailedTasks();
    }
    manager.updateLocalTask("one", { importState: "imported" });
    await manager.retryTask("one", true);
    assert.equal(repairs, 0);
    await manager.retryFailedTasks();
    assert.equal(
        repairs,
        1,
        "an explicit batch retry can still repair an imported partial result",
    );
});

test("partial result events retain capability but old servers never auto-import partials", async () => {
    const { manager, imports } = await fixture([local()]);
    manager.openWindow();
    manager.handleServerTaskEvent(serverUrl, {
        type: "task",
        task: snapshot({
            status: "incomplete",
            resultFiles: { dual: "partial.pdf" },
        }),
    });
    assert.deepEqual(imports, []);
    manager.handleServerTaskEvent(serverUrl, {
        type: "task",
        task: snapshot({
            status: "incomplete",
            resultFiles: { dual: "partial.pdf" },
            canDownloadResult: true,
            updatedAt: "2026-01-01T00:02:00Z",
        }),
    });
    assert.deepEqual(imports, ["one"]);
});

test("stopping the plugin closes streams and prevents late partial imports", async () => {
    const { manager, client, sources, imports } = await fixture([local()]);
    const response = deferred();
    client.listTasks = () => response.promise;
    const starting = manager.start();
    manager.stop();
    response.resolve({
        tasks: [
            snapshot({
                status: "incomplete",
                canDownloadResult: true,
                resultFiles: { dual: "partial.pdf" },
            }),
        ],
    });
    await starting;
    assert.deepEqual(imports, []);
    assert.ok(sources.every((source) => source.closed));
});

test("submission languages and model persist across updates, restart and repair", async () => {
    const { manager, writes, client } = await fixture();
    await manager.submitTask(
        { id: 7 },
        {
            serverUrl,
            sourceLang: "en",
            targetLang: "ja",
            apiConfig: { model: "task-model" },
        },
    );
    manager.handleServerTaskEvent(serverUrl, {
        type: "task",
        task: snapshot({
            updatedAt: "2026-01-01T00:01:00Z",
            status: "incomplete",
        }),
    });
    client.repairTask = async () =>
        snapshot({ attempt: 2, updatedAt: "2026-01-01T00:02:00Z" });
    await manager.repairTask("one");
    const saved = writes.at(-1);
    assert.equal(saved[0].sourceLang, "en");
    assert.equal(saved[0].targetLang, "ja");
    assert.equal(saved[0].model, "task-model");
    const restarted = await fixture(saved);
    restarted.manager.openWindow();
    assert.equal(restarted.manager.getTasks()[0].targetLang, "ja");
    assert.equal(restarted.manager.getTasks()[0].sourceLang, "en");
    assert.equal(restarted.manager.getTasks()[0].model, "task-model");
});

test("model is captured before the submission response and changes trigger persistence", async () => {
    const { manager, client, writes } = await fixture();
    const started = deferred();
    const response = deferred();
    client.createTask = () => {
        started.resolve();
        return response.promise;
    };
    const config = { serverUrl, apiConfig: { model: "submitted-model" } };
    const submission = manager.submitTask({ id: 7 }, config);
    await started.promise;
    config.apiConfig.model = "different-model";
    response.resolve(snapshot());
    await submission;
    assert.equal(manager.getTasks()[0].model, "submitted-model");
    assert.equal(writes.at(-1)[0].model, "submitted-model");
    const count = writes.length;
    manager.updateLocalTask("one", { model: "corrected-model" });
    assert.equal(writes.length, count + 1);
    assert.equal(writes.at(-1)[0].model, "corrected-model");
});

test("diagnostic configurations persist independently and reset for a new attempt", async () => {
    const { manager, client, sources, writes } = await fixture([local()]);
    manager.openWindow();
    const requestedConfiguration = {
        provider: "openai",
        model: "org/requested",
        qps: 10,
        poolSize: 50,
    };
    client.listTasks = async () =>
        taskList(1, [versioned(1, { requestedConfiguration })]);
    await manager.refreshTasks();
    const before = writes.length;
    const effectiveConfiguration = {
        provider: "openai",
        model: "org/resolved",
        protocol: "responses",
        qps: 2,
        poolSize: 4,
    };
    sources[0].onmessage({
        data: JSON.stringify(
            taskEvent(
                versioned(2, {
                    requestedConfiguration,
                    effectiveConfiguration,
                }),
            ),
        ),
    });
    assert.equal(writes.length, before + 1);
    assert.deepEqual(
        writes.at(-1)[0].effectiveConfiguration,
        effectiveConfiguration,
    );
    const restored = await fixture(writes.at(-1));
    restored.manager.openWindow();
    assert.deepEqual(
        restored.manager.getTasks()[0].requestedConfiguration,
        requestedConfiguration,
    );
    assert.deepEqual(
        restored.manager.getTasks()[0].effectiveConfiguration,
        effectiveConfiguration,
    );
    restored.sources[0].onmessage({
        data: JSON.stringify(
            taskEvent(
                versioned(3, {
                    attempt: 2,
                    requestedConfiguration: {
                        ...requestedConfiguration,
                        qps: 2,
                        poolSize: 4,
                    },
                }),
            ),
        ),
    });
    assert.equal(
        restored.manager.getTasks()[0].effectiveConfiguration,
        undefined,
    );
    assert.equal(restored.writes.at(-1)[0].requestedConfiguration.qps, 2);
});

test("submission validates before progress and retains each failed item without alerts", async () => {
    const { manager } = await fixture();
    const deps = globalThis.__taskManagerTests;
    const items = [
        { id: 1, getField: () => "one.pdf" },
        { id: 2, getField: () => "two.pdf" },
    ];
    let selected = [],
        calls = 0;
    globalThis.ztoolkit.getGlobal = (key) => {
        assert.equal(key, "ZoteroPane");
        return { getSelectedItems: () => selected };
    };
    manager.openWindow = () => {};
    manager.refreshTasks = async () => {};
    deps.PDF2zhHelperFactory.getServerConfig = () => ({
        apiConfig: {},
        outputModes: ["dual"],
    });
    manager.submitTask = async (item, _config, warn) => {
        calls++;
        warn("raw protocol warning");
        warn("raw protocol warning");
        if (item.id === 2) throw new Error("secret InternalServerError");
    };
    await manager.processWorker();
    assert.equal(manager.submission.notice.id, "error-select-item");
    assert.equal(calls, 0);
    selected = items;
    await manager.processWorker();
    assert.equal(manager.submitting, false);
    assert.equal(manager.submission.notice.level, "warning");
    assert.match(manager.submission.notice.text, /"success":1,"failed":1/);
    assert.deepEqual(manager.submission.errors, [
        { fileName: "two.pdf", text: "notice-error-unknown" },
    ]);
    assert.deepEqual(manager.submission.warnings, ["notice-api-compatibility"]);
    deps.PDF2zhHelperFactory.getServerConfig = () => ({
        apiConfig: {},
        outputModes: [],
    });
    await manager.processWorker();
    assert.equal(manager.submission.notice.id, "error-select-output");
    assert.equal(manager.submission.errors.length, 0);
    assert.equal(calls, 2);
});

test("a double submission cannot duplicate requests and an all-failed batch remains visible", async () => {
    const { manager } = await fixture();
    const deps = globalThis.__taskManagerTests;
    const gate = deferred();
    let calls = 0;
    globalThis.ztoolkit.getGlobal = () => ({
        getSelectedItems: () => [{ id: 1, getField: () => "paper.pdf" }],
    });
    deps.PDF2zhHelperFactory.getServerConfig = () => ({
        apiConfig: {},
        outputModes: ["dual"],
    });
    manager.openWindow = () => {};
    manager.refreshTasks = async () => {};
    manager.submitTask = async () => {
        calls++;
        await gate.promise;
        throw new Error("network");
    };
    const first = manager.processWorker();
    await Promise.resolve();
    await manager.processWorker();
    assert.equal(calls, 1);
    gate.resolve();
    await first;
    assert.equal(manager.submission.notice.level, "warning");
    assert.match(manager.submission.notice.text, /"success":0,"failed":1/);
});

test("completion notifications coalesce only imported local results and deduplicate repeated events", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { manager } = await fixture([
        local({
            taskId: "a",
            status: "completed",
            importState: "imported",
            importedOutputs: ["1:dual"],
        }),
        local({
            taskId: "b",
            status: "incomplete",
            importState: "imported",
            importedOutputs: ["1:dual"],
        }),
        local({ taskId: "c", status: "completed", importState: "failed" }),
    ]);
    let enabled = true;
    globalThis.__taskManagerTests.PDF2zhHelperFactory.isTrue = () => enabled;
    const sent = [];
    globalThis.Cc = {
        "@mozilla.org/alerts-service;1": {
            getService: () => ({
                showAlertNotification: (...args) => sent.push(args),
            }),
        },
    };
    globalThis.Ci = { nsIAlertsService: {} };
    manager.loadLocalTasks();
    manager.tasks.set(
        "remote",
        local({
            taskId: "remote",
            source: "remote",
            status: "completed",
            importState: "imported",
        }),
    );
    for (const id of ["a", "a", "b", "c", "remote"])
        manager.notifyTranslationCompleted(id);
    assert.equal(sent.length, 0);
    t.mock.timers.tick(2000);
    assert.equal(sent.length, 1);
    assert.equal(sent[0][1], "notice-imported-title");
    assert.match(sent[0][2], /"count":2,"incomplete":1/);
    manager.notifyTranslationCompleted("a");
    t.mock.timers.tick(2000);
    assert.equal(sent.length, 1);
    enabled = false;
    manager.tasks.get("b").importedOutputs.push("2:dual");
    manager.notifyTranslationCompleted("b");
    t.mock.timers.tick(2000);
    assert.equal(sent.length, 1);
    delete globalThis.Cc;
    delete globalThis.Ci;
});

const pagedList = (revision, tasks, visible, options = {}) => ({
    ...taskList(revision, tasks),
    scope: "dashboard",
    visibleTaskIds: visible,
    missingTaskIds: [],
    pagination: {
        nextCursor: "next",
        hasMore: true,
        totalHistory: 40,
        limit: 30,
    },
    ...options,
});

test("one dashboard response saves one complete binding snapshot and notifies once", async () => {
    const saved = Array.from({ length: 32 }, (_, i) =>
        local({ taskId: String(i), itemID: i + 1 }),
    );
    const { manager, client, prefs, writes } = await fixture(saved);
    const rows = saved
        .slice(0, 30)
        .map(({ taskId }) => versioned(1, { taskId, status: "failed" }));
    const ids = rows.map((row) => row.taskId);
    client.listTasks = async () =>
        pagedList(1, rows, ids, { missingTaskIds: ["30", "31"] });
    manager.loadLocalTasks();
    manager.ensureEventStreams();
    const original = prefs.get("extensions.test.taskBindings");
    const observed = [];
    manager.onTasksChanged(() =>
        observed.push(manager.getVisibleTasks().map((task) => task.status)),
    );
    await manager.refreshTasks();
    assert.equal(writes.length, 1);
    assert.equal(prefs.get("extensions.test.taskBindingsBackup"), original);
    assert.deepEqual(
        writes[0].map((row) => row.taskId),
        ids,
    );
    assert.deepEqual(observed, [Array(30).fill("failed")]);
});

test("progress events consider only the affected import and never sort the entire history", async () => {
    const { manager, imports } = await fixture([
        local({ taskId: "other", status: "completed" }),
        local(),
    ]);
    manager.openWindow();
    const getTasks = manager.getTasks.bind(manager);
    let sorts = 0;
    manager.getTasks = () => {
        sorts++;
        return getTasks();
    };
    manager.handleServerTaskEvent(serverUrl, taskEvent(versioned(1)));
    assert.deepEqual(imports, []);
    manager.handleServerTaskEvent(
        serverUrl,
        taskEvent(versioned(2, { status: "completed" })),
    );
    assert.deepEqual(imports, ["one"]);
    assert.equal(sorts, 0);
});

test("progress-only events do not serialize unrelated saved tasks", async () => {
    const { manager, writes } = await fixture([
        local({
            taskId: "history",
            status: "completed",
            importState: "imported",
        }),
        local(),
    ]);
    manager.openWindow();
    manager.handleServerTaskEvent(serverUrl, taskEvent(versioned(1)));
    const count = writes.length;
    let reads = 0;
    Object.defineProperty(manager.tasks.get("history"), "qualitySummary", {
        get() {
            reads++;
            return undefined;
        },
    });
    manager.handleServerTaskEvent(
        serverUrl,
        taskEvent(versioned(2, { overallProgress: 20 })),
    );
    assert.equal(reads, 0);
    assert.equal(writes.length, count);
    manager.handleServerTaskEvent(
        serverUrl,
        taskEvent(versioned(3, { status: "failed" })),
    );
    assert.equal(
        writes.at(-1).find((task) => task.taskId === "one").status,
        "failed",
    );
});

test("interrupted import checkpoints resume once storage recovers without a restart", async () => {
    const { manager, client } = await fixture([local()]);
    const done = versioned(1, {
        status: "completed",
        outputModes: ["mono", "dual"],
    });
    client.listTasks = async () => taskList(1, [done]);
    const set = globalThis.Zotero.Prefs.set;
    let calls = 0;
    manager.importer.importTaskOutputs = async (id) => {
        calls++;
        manager.updateLocalTask(id, { importState: "importing" });
        if (calls === 1) {
            globalThis.Zotero.Prefs.set = () => {
                throw new Error("disk full");
            };
            manager.updateLocalTask(id, { importedOutputs: ["1:mono"] });
            return;
        }
        assert.deepEqual(manager.tasks.get(id).importedOutputs, ["1:mono"]);
        manager.updateLocalTask(id, { importState: "imported" });
    };
    await manager.refreshTasks();
    assert.ok(manager.bindingNotice);
    await manager.refreshTasks();
    assert.equal(calls, 1);
    globalThis.Zotero.Prefs.set = set;
    await manager.refreshTasks();
    assert.equal(calls, 2);
    assert.equal(manager.tasks.get("one").importState, "imported");
    assert.equal(manager.bindingNotice, undefined);
});

test("a storage recovery racing the importer's exit still leaves a resumable checkpoint", async () => {
    const { manager } = await fixture([local({ status: "completed" })]);
    manager.loadLocalTasks();
    manager.importer.importTaskOutputs = async (id) => {
        const set = globalThis.Zotero.Prefs.set;
        globalThis.Zotero.Prefs.set = () => {
            throw new Error("disk full");
        };
        manager.updateLocalTask(id, { importState: "importing" });
        assert.ok(manager.bindingNotice);
        globalThis.Zotero.Prefs.set = set;
        await Promise.resolve();
        manager.notifyTasksChanged();
    };
    await manager.importCompletedLocalTasks();
    assert.equal(manager.bindingNotice, undefined);
    assert.equal(manager.tasks.get("one").importState, "pending");
});

test("history paging keeps local bindings, active work and off-page pending imports", async () => {
    const { manager, client, imports } = await fixture([
        local({
            taskId: "old-imported",
            status: "completed",
            importState: "imported",
        }),
        local({ taskId: "pending-result" }),
    ]);
    const running = versioned(1, { taskId: "running" });
    const first = versioned(1, { taskId: "first", status: "completed" });
    const pending = versioned(1, {
        taskId: "pending-result",
        status: "completed",
        resultFiles: { dual: "a.pdf" },
    });
    let tracked;
    client.listTasks = async (_url, page) => {
        tracked = page.tracked;
        return page.cursor
            ? pagedList(
                  2,
                  [
                      running,
                      versioned(1, { taskId: "second", status: "completed" }),
                  ],
                  ["running", "second"],
                  {
                      pagination: {
                          nextCursor: "last",
                          hasMore: false,
                          totalHistory: 40,
                          limit: 30,
                      },
                  },
              )
            : pagedList(1, [running, first, pending], ["running", "first"]);
    };
    await manager.refreshTasks();
    assert.ok(tracked.includes("pending-result"));
    assert.ok(
        manager.getTasks().some((task) => task.taskId === "old-imported"),
    );
    assert.ok(
        !manager
            .getVisibleTasks()
            .some((task) => task.taskId === "old-imported"),
    );
    assert.ok(imports.includes("pending-result"));
    await manager.changeHistoryPage(1);
    assert.equal(manager.getHistoryPage().page, 2);
    assert.equal(manager.getHistoryPage().hasMore, false);
    assert.ok(
        manager.getVisibleTasks().some((task) => task.taskId === "running"),
    );
    assert.ok(
        manager.getVisibleTasks().some((task) => task.taskId === "second"),
    );
    assert.ok(
        !manager.getTasks().some((task) => task.taskId === "first"),
        "remote off-page records are released",
    );
    assert.ok(
        manager.getTasks().some((task) => task.taskId === "old-imported"),
    );
});

test("only explicitly missing tracked tasks are removed by a paged snapshot", async () => {
    const { manager, client } = await fixture([
        local({ taskId: "kept", importState: "imported", status: "completed" }),
        local({ taskId: "deleted" }),
    ]);
    client.listTasks = async () =>
        pagedList(1, [], [], { missingTaskIds: ["deleted"] });
    await manager.refreshTasks();
    assert.deepEqual(
        manager.getTasks().map((task) => task.taskId),
        ["kept"],
    );
});

test("failed page fetch restores the previous page and expired cursors reset to the first page", async () => {
    const { manager, client } = await fixture();
    client.listTasks = async (_url, page) => {
        if (page.cursor) throw new Error("offline");
        return pagedList(1, [versioned(1, { status: "completed" })], ["one"]);
    };
    await manager.refreshTasks();
    await assert.rejects(manager.changeHistoryPage(1), /offline/);
    assert.equal(manager.getHistoryPage().page, 1);
    assert.equal(manager.getVisibleTasks()[0].taskId, "one");
    client.listTasks = async (_url, page) => {
        if (page.cursor)
            throw Object.assign(new Error("expired"), {
                code: "invalid_task_page",
            });
        return pagedList(2, [], [], {
            pagination: {
                nextCursor: null,
                hasMore: false,
                totalHistory: 0,
                limit: 30,
            },
        });
    };
    await manager.changeHistoryPage(1);
    assert.equal(manager.getHistoryPage().page, 1);
    assert.equal(manager.getHistoryPage().total, 0);
});

test("upgrading an uncertain base64 submission preserves its old request identity", async () => {
    const body = {
        fileName: "paper.pdf",
        fileContent: "data:application/pdf;base64,cGRm",
        dedupScope: "install:1:item",
    };
    const digest = Buffer.from(
        await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(JSON.stringify([serverUrl, body])),
        ),
    ).toString("hex");
    const { manager, client, prefs } = await fixture(
        [],
        JSON.stringify({
            clientId: "install",
            pending: { [digest]: "legacy-uncertain-0001" },
        }),
    );
    const helper = globalThis.__taskManagerTests.PDF2zhHelperFactory;
    helper.prepareFileData = async () => ({
        fileName: "paper.pdf",
        file: new File(["pdf"], "paper.pdf"),
        fingerprint: "new-file-hash",
    });
    helper.buildTaskRequestBody = () => ({
        fileName: "paper.pdf",
        fileContent: undefined,
    });
    helper.blobToBase64 = async () => body.fileContent;
    client.createTask = async (_url, request, _warning, file) => {
        assert.equal(request.requestId, "legacy-uncertain-0001");
        assert.equal(request.fileContent, undefined);
        assert.ok(file instanceof File);
        throw new Error("still uncertain");
    };
    await assert.rejects(
        manager.submitTask({ id: 7, libraryID: 1, key: "item" }, { serverUrl }),
        /still uncertain/,
    );
    const saved = JSON.parse(prefs.get("extensions.test.submissionBindings"));
    assert.equal(saved.version, 2);
    assert.deepEqual(saved.legacyPending, {});
    assert.deepEqual(Object.values(saved.pending), ["legacy-uncertain-0001"]);
    assert.ok(!JSON.stringify(saved).includes("cGRm"));
});

test("damaged local bindings are never partially loaded, overwritten or submitted", async () => {
    const invalid = [
        '{"truncated":',
        "{}",
        "null",
        "[null]",
        JSON.stringify([local(), { taskId: "partial" }]),
        JSON.stringify([local(), local()]),
        JSON.stringify([local({ importedOutputs: { broken: true } })]),
    ];
    for (const raw of invalid) {
        const { manager, prefs, writes, imports, client } = await fixture();
        prefs.set("extensions.test.taskBindings", raw);
        prefs.set(
            "extensions.test.taskBindingsBackup",
            JSON.stringify([local()]),
        );
        let submissions = 0;
        client.createTask = async () => {
            submissions++;
            return snapshot();
        };
        manager.loadLocalTasks();
        assert.equal(manager.tasks.size, 0);
        manager.saveLocalTasks();
        await manager.refreshTasks();
        assert.equal(prefs.get("extensions.test.taskBindings"), raw);
        assert.equal(
            prefs.get("extensions.test.taskBindingsBackup"),
            JSON.stringify([local()]),
        );
        assert.equal(writes.length, 0);
        assert.equal(manager.bindingNotice.text, "notice-error-task-bindings");
        await assert.rejects(manager.submitTask({ id: 7 }, { serverUrl }), {
            code: "task_bindings_unavailable",
        });
        assert.equal(submissions, 0);
        assert.equal(imports.length, 0);
        manager.stop();
    }
});

test("binding read failures and missing primary with a backup keep the store blocked", async () => {
    const first = await fixture();
    globalThis.Zotero.Prefs.get = () => {
        throw new Error("unreadable");
    };
    first.manager.loadLocalTasks();
    first.manager.saveLocalTasks();
    assert.equal(first.writes.length, 0);
    assert.equal(first.manager.bindingBlocked, true);
    first.manager.stop();
    const second = await fixture();
    second.prefs.delete("extensions.test.taskBindings");
    second.prefs.set(
        "extensions.test.taskBindingsBackup",
        JSON.stringify([local()]),
    );
    second.manager.loadLocalTasks();
    second.manager.saveLocalTasks();
    assert.equal(second.manager.bindingBlocked, true);
    assert.equal(second.prefs.has("extensions.test.taskBindings"), false);
});

test("valid bindings back up before changes and detect external damage even with unchanged signature", async () => {
    const { manager, prefs, writes } = await fixture([
        local({ importState: "importing" }),
    ]);
    const original = prefs.get("extensions.test.taskBindings");
    manager.loadLocalTasks();
    assert.equal(manager.tasks.get("one").importState, "pending");
    manager.saveLocalTasks();
    assert.equal(prefs.get("extensions.test.taskBindingsBackup"), original);
    const count = writes.length;
    prefs.set("extensions.test.taskBindings", "external damage");
    manager.saveLocalTasks();
    assert.equal(writes.length, count);
    assert.equal(prefs.get("extensions.test.taskBindings"), "external damage");
    assert.equal(prefs.get("extensions.test.taskBindingsBackup"), original);
    assert.equal(manager.bindingBlocked, true);
});

test("binding backup or primary write failure pauses imports and recovers on retry", async () => {
    for (const suffix of ["taskBindingsBackup", "taskBindings"]) {
        const { manager, prefs, imports } = await fixture([
            local({ status: "completed", canDownloadResult: true }),
        ]);
        manager.loadLocalTasks();
        const original = prefs.get("extensions.test.taskBindings");
        const set = globalThis.Zotero.Prefs.set;
        globalThis.Zotero.Prefs.set = (key, value) => {
            if (key === "extensions.test." + suffix)
                throw new Error("disk full");
            set(key, value);
        };
        manager.saveLocalTasks();
        assert.equal(prefs.get("extensions.test.taskBindings"), original);
        assert.equal(
            manager.bindingNotice.text,
            "notice-error-task-bindings-save",
        );
        await manager.importCompletedLocalTasks();
        assert.equal(imports.length, 0);
        assert.throws(() => manager.requireBindings(), {
            code: "task_bindings_write_failed",
        });
        globalThis.Zotero.Prefs.set = set;
        manager.requireBindings();
        assert.equal(manager.bindingNotice, undefined);
        await manager.importCompletedLocalTasks();
        assert.deepEqual(imports, ["one"]);
        manager.stop();
    }
});
