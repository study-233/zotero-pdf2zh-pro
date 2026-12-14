import assert from "node:assert/strict";
import fs from "node:fs";
import { URL } from "node:url";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { JSDOM } from "jsdom";
import { taskWindowMessage } from "./helpers/taskWindowLocale.mjs";

const markup = fs.readFileSync(
    new URL("../addon/content/taskManager.xhtml", import.meta.url),
    "utf8",
);

const task = (changes = {}) => ({
    taskId: "preview",
    fileName: "A long paper title.pdf",
    service: "openai",
    outputModes: ["dual"],
    source: "local",
    status: "running",
    stage: "Translate Paragraphs",
    importState: "pending",
    ...changes,
});

async function fixture(locale, tasks = [], overrides = {}) {
    let changed;
    const calls = [];
    const api = {
        locale,
        message: taskWindowMessage(locale),
        getTasks: () => tasks,
        getHistoryPage: () => ({ supported: true, total: 0, page: 1 }),
        getEventStreamState: () => ({ total: 2, connected: 1 }),
        onTasksChanged: (listener) => {
            changed = listener;
            return () => {};
        },
        refreshTasks: async () => {},
        retryFailedTasks: async () => calls.push("retry-page"),
        clearFailedTasks: async () => calls.push("clear-failed"),
        ...overrides,
    };
    const dom = new JSDOM(markup, {
        contentType: "application/xhtml+xml",
        runScripts: "dangerously",
        pretendToBeVisual: true,
        beforeParse(window) {
            window.arguments = [api];
        },
    });
    await new Promise((resolve) =>
        dom.window.addEventListener("DOMContentLoaded", resolve, {
            once: true,
        }),
    );
    await new Promise((resolve) => dom.window.requestAnimationFrame(resolve));
    return { dom, document: dom.window.document, calls, update: changed };
}

test("rapid updates read the latest tasks once per frame", async () => {
    const { dom, document, update } = await fixture("en-US", [task()]);
    try {
        let reads = 0;
        dom.window.arguments[0].getTasks = () => {
            reads++;
            return [task({ fileName: "latest.pdf" })];
        };
        for (let i = 0; i < 20; i++) update();
        await new Promise((resolve) =>
            dom.window.requestAnimationFrame(resolve),
        );
        assert.equal(reads, 1);
        assert.equal(document.querySelector(".name").textContent, "latest.pdf");
    } finally {
        dom.window.close();
    }
});

test("a failed resume can be retried when the refreshed task is unchanged", async () => {
    const { dom, document } = await fixture(
        "en-US",
        [task({ status: "paused", canResume: true })],
        {
            resumeTask: async () => {
                throw new Error("offline");
            },
        },
    );
    try {
        const button = document.querySelector(
            ".footer-actions .button.primary",
        );
        assert.equal(button.hidden, false);
        button.click();
        assert.equal(button.disabled, true);
        await new Promise((resolve) =>
            dom.window.requestAnimationFrame(() =>
                dom.window.requestAnimationFrame(resolve),
            ),
        );
        assert.equal(button.disabled, false);
    } finally {
        dom.window.close();
    }
});

test("retry import locks out batch repair and retires the old button before the next frame", async () => {
    const rows = [
        task({
            status: "incomplete",
            importState: "failed",
            canDownloadResult: true,
            resultFiles: { dual: "a.pdf" },
        }),
    ];
    let release;
    const pending = new Promise((resolve) => {
        release = resolve;
    });
    const attempts = [];
    const { dom, document, calls, update } = await fixture("en-US", rows, {
        async retryTask(id, importOnly) {
            attempts.push([id, importOnly]);
            await pending;
            rows[0] = { ...rows[0], importState: "imported" };
        },
    });
    try {
        const button = [
            ...document.querySelectorAll(".footer-actions button"),
        ].find((node) => node.textContent === "Retry import");
        button.click();
        update();
        await new Promise((resolve) =>
            dom.window.requestAnimationFrame(resolve),
        );
        document.getElementById("retry-all-failed-btn").click();
        assert.deepEqual(calls, []);
        // Let the action settle while the next frame is still pending.
        dom.window.requestAnimationFrame = () => 1;
        release();
        await setImmediate();
        button.click();
        assert.deepEqual(attempts, [["preview", true]]);
        assert.ok(button.hidden);
    } finally {
        release();
        dom.window.close();
    }
});

test("a progress update cannot re-enable a pending bulk retry or allow conflicting cleanup", async () => {
    let release;
    const pending = new Promise((resolve) => {
        release = resolve;
    });
    const { dom, document, update, calls } = await fixture(
        "en-US",
        [task({ status: "failed" })],
        {
            retryFailedTasks() {
                calls.push("retry");
                return pending;
            },
        },
    );
    try {
        const retry = document.getElementById("retry-all-failed-btn");
        const clear = document.getElementById("clear-failed-btn");
        retry.click();
        update();
        await new Promise((resolve) =>
            dom.window.requestAnimationFrame(resolve),
        );
        retry.click();
        clear.click();
        assert.deepEqual(calls, ["retry"]);
        assert.equal(retry.disabled, true);
        assert.equal(clear.disabled, true);
        release();
        await new Promise((resolve) =>
            dom.window.requestAnimationFrame(() =>
                dom.window.requestAnimationFrame(resolve),
            ),
        );
        assert.equal(retry.disabled, false);
        assert.equal(clear.disabled, false);
    } finally {
        release();
        dom.window.close();
    }
});

for (const locale of ["zh-CN", "en-US"]) {
    test(`${locale}: real XHTML renders concise localized copy and preserves operation scope`, async () => {
        const { dom, document, calls } = await fixture(locale, [
            task({ status: "failed" }),
        ]);
        try {
            assert.equal(document.documentElement.lang, locale);
            assert.equal(document.querySelectorAll(".card").length, 1);
            assert.equal(
                document.getElementById("filter-count-failed").textContent,
                "1",
            );
            assert.equal(document.getElementById("history-pager").hidden, true);
            assert.equal(
                document.getElementById("connection-label").textContent,
                locale === "zh-CN" ? "连接中" : "Connecting",
            );
            assert.match(
                document.getElementById("connection-status").title,
                /1\/2/,
            );
            assert.doesNotMatch(
                document.querySelector(".page").textContent,
                /task-ui-|已显示任务|跟踪翻译进度/,
            );
            if (locale === "en-US")
                assert.doesNotMatch(
                    document.querySelector(".page").textContent,
                    /[\p{Script=Han}]/u,
                );
            document.getElementById("retry-all-failed-btn").click();
            await new Promise((resolve) =>
                dom.window.requestAnimationFrame(resolve),
            );
            document.getElementById("clear-failed-btn").click();
            await new Promise((resolve) => dom.window.setTimeout(resolve, 40));
            assert.deepEqual(calls, ["retry-page", "clear-failed"]);
        } finally {
            dom.window.close();
        }
    });

    test(`${locale}: review details remain available without request metrics`, async () => {
        const { dom, document, update } = await fixture(locale, [
            task({
                qualitySummary: {
                    selected: 3,
                    notSelected: 7,
                    checked: 2,
                    passed: 1,
                    corrected: 1,
                    failed: 0,
                    unchecked: 1,
                    paragraphLimit: 3,
                    requestsUsed: 2,
                    requestLimit: 4,
                },
            }),
        ]);
        try {
            const toggle = document.querySelector(".metrics-toggle");
            const rail = document.querySelector(".metric-rail");
            assert.equal(rail.tabIndex, 0);
            assert.equal(toggle.hidden, false);
            assert.equal(toggle.getAttribute("aria-expanded"), "false");
            toggle.click();
            assert.equal(
                document.querySelector(".metrics-panel").hidden,
                false,
            );
            assert.equal(
                document.querySelector(".observability-detail-grid").hidden,
                true,
            );
            assert.match(
                document.querySelector(".review-detail").textContent,
                /2\/10/,
            );
            update();
            await new Promise((resolve) =>
                dom.window.requestAnimationFrame(resolve),
            );
            assert.equal(toggle.getAttribute("aria-expanded"), "true");
            toggle.click();
            assert.equal(document.querySelector(".metrics-panel").hidden, true);
        } finally {
            dom.window.close();
        }
    });
}

test("cleanup uses all loaded service records rather than the active page or failure filter", async () => {
    const { dom, document } = await fixture("zh-CN", [
        task({ status: "incomplete" }),
    ]);
    try {
        assert.equal(
            document.getElementById("clear-failed-btn").disabled,
            true,
        );
        dom.window.arguments[0].hasFailedTasks = () => true;
        dom.window.renderFilterCounts([]);
        assert.equal(
            document.getElementById("clear-failed-btn").disabled,
            false,
        );
        dom.window.arguments[0].hasFailedTasks = () => false;
        dom.window.renderFilterCounts([]);
        assert.equal(
            document.getElementById("clear-failed-btn").disabled,
            true,
        );
    } finally {
        dom.window.close();
    }
});

for (const locale of ["zh-CN", "en-US"]) {
    test(`${locale}: timing and speed stay in the rail, details preserve breakdown`, async () => {
        const { dom, document } = await fixture(locale, [
            task({
                timing: {
                    totalSeconds: 66,
                    queueSeconds: 0.007,
                    executionSeconds: 65.993,
                    complete: true,
                },
                metrics: {
                    throughput: {
                        outputTokensPerSecond: 123.4,
                        etaSeconds: 59.9,
                    },
                },
            }),
        ]);
        try {
            const rail = document.querySelector(".metric-rail");
            const elapsed = rail.querySelector('[data-metric="elapsed"]');
            const eta = rail.querySelector('[data-metric="eta"]');
            assert.equal(elapsed.textContent, "00:01:06");
            assert.equal(eta.textContent, "00:01:00");
            for (const [value, label] of [
                [elapsed, locale === "zh-CN" ? "已用" : "Elapsed"],
                [eta, locale === "zh-CN" ? "剩余" : "Remaining"],
            ]) {
                assert.equal(value.previousElementSibling.textContent, label);
                assert.equal(value.closest("[title]"), null);
                assert.equal(
                    value.parentElement.querySelector("[title]"),
                    null,
                );
            }
            assert.match(rail.textContent, /123.4 tokens\/s/);
            assert.doesNotMatch(rail.textContent, /排队|执行|Queue|Execution/);
            assert.equal(document.querySelector(".metrics-panel").hidden, true);
            document.querySelector(".metrics-toggle").click();
            assert.match(
                document.querySelector(".observability-detail-grid")
                    .textContent,
                /7 ms/,
            );
            assert.equal(
                document.querySelector(".metric-rail").getAttribute("tabindex"),
                "0",
            );
        } finally {
            dom.window.close();
        }
    });
}
