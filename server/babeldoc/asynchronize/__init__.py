import asyncio


class Args:
    def __init__(self, args, kwargs):
        self.args = args
        self.kwargs = kwargs


class AsyncCallback:
    def __init__(self):
        self.queue = asyncio.Queue()
        self.finished = False
        self.loop = asyncio.get_event_loop()

    def _deliver(self, event, terminal):
        # Both the queue and the terminal flag belong to the event loop. A worker
        # must never mark the stream finished before its last item is visible.
        if not self.finished:
            self.queue.put_nowait(event)
            self.finished = terminal

    def step_callback(self, *args, **kwargs):
        self.loop.call_soon_threadsafe(self._deliver, Args(args, kwargs), False)

    def finished_callback(self, *args, **kwargs):
        self.loop.call_soon_threadsafe(self._deliver, Args(args, kwargs), True)

    def worker_done(self, future):
        """Wake consumers even if a worker exited before publishing a terminal event."""
        if not self.finished:
            error = asyncio.CancelledError() if future.cancelled() else future.exception()
            if error is None:
                error = RuntimeError("PDF worker exited without a translation result")
            self._deliver(Args((), {"type": "error", "error": error}), True)

    def __await__(self):
        # Since this implements __anext__, this can return itself
        return self.queue.get().__await__()

    def __aiter__(self):
        # Since this implements __anext__, this can return itself
        return self

    async def __anext__(self):
        # Keep waiting for the queue if a) we haven't finished, or b) if the queue is still full. This lets us finish
        # processing the remaining items even after we've finished
        if self.finished and self.queue.empty():
            raise StopAsyncIteration

        result = await self.queue.get()
        return result
