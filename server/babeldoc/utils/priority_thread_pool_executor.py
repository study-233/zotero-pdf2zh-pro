# thanks to:
# https://github.com/oleglpts/PriorityThreadPoolExecutor/blob/master/PriorityThreadPoolExecutor/__init__.py
# https://github.com/oleglpts/PriorityThreadPoolExecutor/issues/4

import asyncio
import itertools
import logging
import queue
import sys
import threading
import weakref
from concurrent.futures.thread import ThreadPoolExecutor, _threads_queues, _worker
from functools import partial

from pdf2zh_pro.translator.cache_lifecycle import cache_connection_scope

logger = logging.getLogger(__name__)


class _PriorityQueue(queue.PriorityQueue):
    """Order queued paragraphs, returning normal work items to the stdlib pool."""

    def _init(self, maxsize):
        super()._init(maxsize)
        self._sequence = itertools.count()

    def _put(self, item):
        # None is the executor's exit signal. Drain even very low-priority work
        # before exiting; the sequence keeps equal priorities in FIFO order.
        priority = float("inf") if item is None else item.fn.priority
        super()._put((priority, next(self._sequence), item))

    def _get(self):
        return super()._get()[2]


@cache_connection_scope()
def _run_worker(*args):
    _worker(*args)


def _report_failure(future):
    if not future.cancelled():
        error = future.exception()
        if error is not None and not isinstance(error, asyncio.CancelledError):
            logger.warning("Translation worker failed (%s)", type(error).__name__)


class PriorityThreadPoolExecutor(ThreadPoolExecutor):
    """Retain stdlib cancellation, shutdown and interpreter-exit semantics."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._work_queue = _PriorityQueue()

    def submit(self, fn, /, *args, priority=sys.maxsize, **kwargs):
        # Do not mutate callables shared by multiple paragraphs.
        job = partial(fn, *args, **kwargs)
        job.priority = priority
        future = super().submit(job)
        future.add_done_callback(_report_failure)
        return future

    def __exit__(self, exc_type, exc_val, exc_tb):
        self.shutdown(wait=True, cancel_futures=isinstance(exc_val, asyncio.CancelledError))
        return False

    def _adjust_thread_count(self):
        # Python 3.12/3.13 have no worker teardown hook. Wrap only the worker
        # entry point so its SQLite connections close on their owning thread.
        if self._idle_semaphore.acquire(timeout=0):
            return
        if len(self._threads) >= self._max_workers:
            return

        def wake_on_release(_, q=self._work_queue):
            q.put(None)

        thread = threading.Thread(
            name=f"{self._thread_name_prefix}_{len(self._threads)}",
            target=_run_worker,
            args=(weakref.ref(self, wake_on_release), self._work_queue,
                  self._initializer, self._initargs),
        )
        thread.start()
        self._threads.add(thread)
        _threads_queues[thread] = self._work_queue
