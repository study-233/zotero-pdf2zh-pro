from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

SERVER_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SERVER_DIR))

from pdf2zh_pro.pdf import TranslationOutputFile
from task_manager import TaskManager
from task_manager import TaskRecord
from observability import empty_metrics


class TaskManagerTests(unittest.TestCase):
    def test_memory_queue_keeps_fifo_and_skips_superseded_jobs(self):
        with tempfile.TemporaryDirectory() as tmp:
            manager = TaskManager(Path(tmp) / "tasks.json")
            calls = []
            for task_id in ("last", "first"):
                manager._tasks[task_id] = TaskRecord(
                    task_id, "input.pdf", "openai", ["dual"], {"id": task_id},
                    Path(tmp), status="completed",
                )

            def sync(_path, payload, **kwargs):
                calls.append(payload["id"])
                if len(calls) == 1:
                    raise OSError("busy")
                if payload["id"] == "first":
                    # A manual retry must supersede the delayed background retry.
                    manager._schedule_memory_sync("last")

            try:
                with patch("task_manager.time") as clock, \
                     patch("translation_memory.sync_recovery", side_effect=sync), \
                     patch.object(manager._memory_condition, "wait", side_effect=AssertionError("stale retry")), \
                     patch.object(manager, "_memory_worker", object()):
                    clock.monotonic.return_value = 10
                    manager._schedule_memory_sync("last")
                    manager._schedule_memory_sync("first")
                    manager._schedule_memory_sync("first")
                    manager._sync_memories()
                    self.assertIsNone(manager._memory_worker)
                self.assertEqual(calls, ["last", "first", "last"])
                self.assertEqual(manager.get_task("last")["translationMemorySync"], "synced")
            finally:
                manager.close()
                manager.diagnostics.flush(timeout=2)

    def test_global_diagnostics_bound_history_before_serialization(self):
        with tempfile.TemporaryDirectory() as tmp:
            manager = TaskManager()
            for index in range(2002):
                task_id = f"task-{index}"
                manager._tasks[task_id] = TaskRecord(
                    task_id, "input.pdf", "openai", ["dual"], {}, Path(tmp), status="completed",
                )
            with patch.object(manager._tasks["task-0"], "to_dict") as omitted:
                exported = manager.export_diagnostics()
                omitted.assert_not_called()
            self.assertTrue(exported["truncated"])
            self.assertEqual(len(exported["tasks"]), 2000)
            self.assertEqual(exported["tasks"][0]["taskId"], "task-2")
            self.assertEqual(exported["tasks"][-1]["taskId"], "task-2001")
            self.assertEqual(exported["evidence"]["omittedTasks"], 1999)
            single = manager.export_diagnostics("task-0")
            self.assertEqual([row["taskId"] for row in single["tasks"]], ["task-0"])
            self.assertEqual(single["evidence"]["omittedTasks"], 0)

    def test_retry_and_repair_preserve_downloaded_glossary_snapshot(self):
        for repair in (False, True):
            with self.subTest(repair=repair), tempfile.TemporaryDirectory() as temp:
                workspace = Path(temp)
                source = workspace / "input.pdf"
                source.write_bytes(b"%PDF-1.4\n")
                rows = [{"source": "model", "target": "模型", "tgt_lng": "zh-cn"}]
                packs = [{"id": "computing", "version": "1", "sha256": "a" * 64}]
                manager = TaskManager()
                manager._tasks["task"] = TaskRecord(
                    task_id="task", file_name="input.pdf", service="openai",
                    output_modes=["dual"], workspace_dir=workspace,
                    request_payload={"input_path": str(source), "output_dir": str(workspace / "output"),
                                     "glossary_entries": rows, "glossary_packs": packs},
                    status="incomplete" if repair else "failed",
                )
                with patch.object(manager, "_start_worker_locked"):
                    manager.retry_task("task", repair=repair)
                self.assertEqual(manager._tasks["task"].request_payload["glossary_entries"], rows)
                self.assertEqual(manager._tasks["task"].request_payload["glossary_packs"], packs)

    def test_trial_pages_survive_restart_retry_and_repair(self):
        for repair in (False, True):
            with self.subTest(repair=repair), tempfile.TemporaryDirectory() as tmp:
                workspace = Path(tmp)
                source = workspace / 'input.pdf'
                source.touch()
                path = workspace / 'tasks.json'
                manager = TaskManager(path)
                manager._tasks['trial'] = TaskRecord(task_id='trial', file_name='input.pdf', service='openai',
                    output_modes=['mono'], workspace_dir=workspace, status='incomplete' if repair else 'failed',
                    request_payload={'input_path': str(source), 'output_dir': str(workspace/'output'), 'trial_pages': '1,3-5'})
                manager._save_persistent_tasks()
                manager.close()
                restored = TaskManager(path)
                try:
                    self.assertEqual(restored.get_task('trial')['trialPages'], '1,3-5')
                    with patch.object(restored, '_start_worker_locked'):
                        retried = restored.retry_task('trial', repair=repair)
                    self.assertEqual(retried['trialPages'], '1,3-5')
                finally:
                    restored.close()

    def test_saved_limits_survive_restart_and_legacy_repair(self):
        cases = [
            ({"profile_limits": True, "qps": 8, "pool_size": 5, "retry_count": 0, "retry_interval": 0}, 8, 5),
            ({"qps": 8, "pool_size": 5}, 2, 4),
            ({"qps": 1, "pool_size": 1}, 1, 1),
            ({}, 2, 4),
        ]
        for saved, repair_qps, repair_pool in cases:
            for repair in (False, True):
                with self.subTest(saved=saved, repair=repair), tempfile.TemporaryDirectory() as tmp:
                    workspace = Path(tmp)
                    source = workspace / "input.pdf"
                    source.touch()
                    store = workspace / "tasks.json"
                    manager = TaskManager(store)
                    manager._tasks["old"] = TaskRecord(
                        task_id="old", file_name="input.pdf", service="openai", workspace_dir=workspace,
                        status="incomplete" if repair else "failed", output_modes=["mono"],
                        request_payload={"input_path": str(source), "trial_pages": "1-3", **saved},
                    )
                    manager._save_persistent_tasks()
                    manager.close()
                    restored = TaskManager(store)
                    try:
                        with patch.object(restored, "_start_worker_locked"):
                            restored.retry_task("old", repair=repair)
                        payload = restored._tasks["old"].request_payload
                        expected = {**saved, "qps": repair_qps, "pool_size": repair_pool} if repair else saved
                        for key in ("qps", "pool_size", "retry_count", "retry_interval", "profile_limits"):
                            if key in expected:
                                self.assertEqual(payload[key], expected[key])
                            else:
                                self.assertNotIn(key, payload)
                        self.assertEqual(payload["trial_pages"], "1-3")
                    finally:
                        restored.close()

    def test_retry_and_repair_preserve_original_review_choice(self):
        for repair in (False, True):
            for enabled in (False, True):
                with self.subTest(repair=repair, enabled=enabled), tempfile.TemporaryDirectory() as temp:
                    workspace = Path(temp)
                    source = workspace / "input.pdf"
                    source.write_bytes(b"%PDF-1.4\n")
                    manager = TaskManager()
                    manager._tasks["task"] = TaskRecord(
                        task_id="task", file_name="input.pdf", service="openai",
                        output_modes=["dual"], workspace_dir=workspace,
                        request_payload={"input_path": str(source), "output_dir": str(workspace / "output"),
                                         "semantic_review": enabled},
                        status="incomplete" if repair else "failed",
                    )
                    with patch.object(manager, "_start_worker_locked"):
                        manager.retry_task("task", repair=repair)
                    self.assertIs(manager._tasks["task"].request_payload["semantic_review"], enabled)

    def test_legacy_metrics_cost_is_ignored(self):
        original = empty_metrics()
        original["cost"] = {"amount": 1.2}
        record = TaskManager._record_from_persistence({
            "task_id": "legacy", "file_name": "paper.pdf", "service": "openai",
            "workspace_dir": "/tmp/legacy", "metrics": original,
        })
        self.assertNotIn("cost", record.to_dict()["metrics"])
        self.assertIn("cost", original)

    def test_retry_increments_attempt_and_keeps_workspace(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            workspace_dir = Path(temp_dir) / "workspace"
            output_dir = workspace_dir / "output"
            input_path = workspace_dir / "paper.pdf"
            output_dir.mkdir(parents=True)
            input_path.write_bytes(b"%PDF-1.4\n")
            stale_output = output_dir / "stale.pdf"
            stale_output.write_bytes(b"stale")

            manager = TaskManager()
            manager._tasks["task-1"] = TaskRecord(
                task_id="task-1",
                file_name="paper.pdf",
                service="openai",
                output_modes=["dual"],
                request_payload={
                    "input_path": str(input_path),
                    "output_dir": str(output_dir),
                },
                workspace_dir=workspace_dir,
                status="failed",
                stage="failed",
                error="boom",
                attempt=1,
            )

            with patch.object(manager, "_start_worker_locked"):
                snapshot = manager.retry_task("task-1")

            self.assertIsNotNone(snapshot)
            self.assertEqual(snapshot["attempt"], 2)
            self.assertEqual(snapshot["status"], "queued")
            self.assertIsNotNone(snapshot["metrics"])
            self.assertTrue(workspace_dir.exists())
            self.assertTrue(output_dir.exists())
            self.assertTrue(stale_output.exists())
            self.assertNotEqual(manager._tasks["task-1"].request_payload["output_dir"], str(output_dir))
            self.assertEqual(manager._tasks["task-1"].attempt, 2)

    def test_persistence_restores_failed_and_completed_tasks(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            temp_path = Path(temp_dir)
            persistence_path = temp_path / "tasks.json"
            completed_workspace = temp_path / "completed"
            completed_output = completed_workspace / "paper.dual.pdf"
            completed_output.parent.mkdir()
            completed_output.write_bytes(b"%PDF-1.4\n")

            metrics = empty_metrics()
            metrics["localCache"]["hits"] = 7
            manager = TaskManager(persistence_path=persistence_path)
            manager._tasks["failed-1"] = TaskRecord(
                task_id="failed-1",
                file_name="failed.pdf",
                service="openai",
                output_modes=["mono"],
                request_payload={},
                workspace_dir=temp_path / "failed",
                status="failed",
                stage="failed",
                error="boom",
                attempt=3,
                metrics=metrics,
            )
            manager._tasks["completed-1"] = TaskRecord(
                task_id="completed-1",
                file_name="paper.pdf",
                service="openai",
                output_modes=["dual"],
                request_payload={},
                workspace_dir=completed_workspace,
                status="completed",
                stage="completed",
                overall_progress=100.0,
                result_files={
                    "dual": TranslationOutputFile(
                        output_mode="dual",
                        output_path=completed_output,
                        filename=completed_output.name,
                    )
                },
            )
            manager._tasks["running-1"] = TaskRecord(
                task_id="running-1",
                file_name="running.pdf",
                service="openai",
                output_modes=["dual"],
                request_payload={},
                workspace_dir=temp_path / "running",
                status="running",
            )

            manager._save_persistent_tasks()

            restored = TaskManager(persistence_path=persistence_path)
            self.assertIsNotNone(restored.get_task("failed-1"))
            self.assertEqual(restored.get_task("failed-1")["attempt"], 3)
            self.assertEqual(
                restored.get_task("failed-1")["metrics"]["localCache"]["hits"],
                7,
            )
            self.assertEqual(restored.get_task("running-1")["status"], "incomplete")

            result = restored.get_result_file("completed-1", "dual")
            self.assertIsNotNone(result)
            _, result_file = result
            self.assertIsNotNone(result_file)
            self.assertEqual(result_file.output_path, completed_output)
            self.assertEqual(
                restored.get_task("completed-1")["resultFiles"],
                {"dual": "paper.dual.pdf"},
            )

            old_record = TaskManager._record_from_persistence(
                {
                    "task_id": "old-1",
                    "file_name": "old.pdf",
                    "service": "deepseek",
                    "output_modes": ["dual"],
                    "request_payload": {},
                    "workspace_dir": "/tmp/old",
                    "status": "failed",
                }
            )
            self.assertIsNotNone(old_record)
            self.assertEqual(old_record.to_dict()["metrics"], empty_metrics())

    def test_subscriber_overflow_requires_resync_without_unbounded_growth(self) -> None:
        manager = TaskManager()
        subscription = manager.subscribe()

        for index in range(200):
            record = TaskRecord(f"task-{index}", "paper.pdf", "openai", ["dual"], {}, Path("."))
            with manager._lock:
                manager._deleted_locked(record)

        self.assertEqual(subscription.event_queue.qsize(), 128)
        event = manager.next_subscription_event(subscription, timeout=0)
        self.assertEqual(event, {"type": "resync", **manager.sync_metadata()})
        self.assertEqual(event["revision"], 200)
        self.assertEqual(manager.next_subscription_event(subscription, timeout=0), event)

    def test_result_availability_tracks_terminal_state_and_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            output = Path(tmp) / "partial.pdf"
            output.write_bytes(b"%PDF-1.4")
            manager = TaskManager()
            record = TaskRecord("task", "paper.pdf", "openai", ["dual"], {}, Path(tmp),
                                result_files={"dual": TranslationOutputFile("dual", output, output.name)})
            manager._tasks["task"] = record
            for status in ["completed", "incomplete", "queued", "running", "cancelling", "cancelled", "failed"]:
                record.status = status
                expected = status in {"completed", "incomplete"}
                self.assertEqual(record.to_dict()["canDownloadResult"], expected)
                self.assertEqual(manager.get_result_file("task", "dual")[1] is not None, expected)
            record.status = "incomplete"
            output.unlink()
            self.assertFalse(record.to_dict()["canDownloadResult"])
            self.assertIsNone(manager.get_result_file("task", "dual")[1])

    def test_missing_result_file_is_not_returned(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            output_path = Path(temp_dir) / "missing.pdf"
            manager = TaskManager()
            manager._tasks["task-1"] = TaskRecord(
                task_id="task-1",
                file_name="paper.pdf",
                service="openai",
                output_modes=["dual"],
                request_payload={},
                workspace_dir=Path(temp_dir),
                status="completed",
                result_files={
                    "dual": TranslationOutputFile(
                        output_mode="dual",
                        output_path=output_path,
                        filename=output_path.name,
                    )
                },
            )

            record, result_file = manager.get_result_file("task-1", "dual")

        self.assertEqual(record.task_id, "task-1")
        self.assertIsNone(result_file)


if __name__ == "__main__":
    unittest.main()
