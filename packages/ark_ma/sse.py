import re
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime


@dataclass(frozen=True)
class RawFrame:
    timestamp: str
    byte_length: int
    raw: str
    comments: list[str]
    event: str
    data: str | None


_LINE = re.compile(rb"\r\n|\n")


class SSEDecoder:
    def __init__(
        self,
        on_raw_frame: Callable[[RawFrame], None] | None = None,
        clock=lambda: datetime.now().astimezone().isoformat(),
    ):
        self.buffer = bytearray()
        self.clock = clock
        self.on_raw_frame = on_raw_frame
        self._raw = bytearray()
        self._comments: list[str] = []
        self._data: list[str] = []
        self._event = ""

    def _emit(self, raw_bytes: bytes, comments: list[str], event: str, data: list[str]) -> RawFrame:
        frame = RawFrame(
            self.clock(),
            len(raw_bytes),
            raw_bytes.decode(),
            comments,
            event,
            "\n".join(data) if data else None,
        )
        if self.on_raw_frame:
            self.on_raw_frame(frame)
        return frame

    def feed(self, chunk: bytes) -> list[RawFrame]:
        self.buffer.extend(chunk)
        frames: list[RawFrame] = []
        while match := _LINE.search(self.buffer):
            end = match.end()
            raw_line = bytes(self.buffer[:end])
            del self.buffer[:end]
            body = raw_line[:-2] if raw_line.endswith(b"\r\n") else raw_line[:-1]
            if not body:
                if self._raw:
                    self._raw.extend(raw_line)
                    frames.append(self._emit(bytes(self._raw), self._comments, self._event, self._data))
                    self._raw.clear()
                    self._comments, self._data, self._event = [], [], ""
                continue
            line = body.decode()
            if line.startswith(":"):
                comment = line[1:].removeprefix(" ")
                if not self._raw:
                    frames.append(self._emit(raw_line, [comment], "", []))
                else:
                    self._raw.extend(raw_line)
                    self._comments.append(comment)
                continue
            self._raw.extend(raw_line)
            name, _, value = line.partition(":")
            value = value.removeprefix(" ")
            if name == "data":
                self._data.append(value)
            elif name == "event":
                self._event = value
        return frames
