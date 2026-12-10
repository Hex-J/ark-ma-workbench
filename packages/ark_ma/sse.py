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


class SSEDecoder:
    def __init__(
        self,
        on_raw_frame: Callable[[RawFrame], None] | None = None,
        clock=lambda: datetime.now().astimezone().isoformat(),
    ):
        self.buffer = bytearray()
        self.clock = clock
        self.on_raw_frame = on_raw_frame

    def feed(self, chunk: bytes) -> list[RawFrame]:
        self.buffer.extend(chunk)
        frames = []
        while match := re.search(rb"\r?\n\r?\n", self.buffer):
            end = match.end()
            raw = bytes(self.buffer[:end]).decode()
            del self.buffer[:end]
            comments, data = [], []
            event = ""
            for line in raw.replace("\r\n", "\n").split("\n"):
                name, _, value = line.partition(":")
                value = value.removeprefix(" ")
                if line.startswith(":"):
                    comments.append(value)
                elif name == "data":
                    data.append(value)
                elif name == "event":
                    event = value
            frame = RawFrame(self.clock(), end, raw, comments, event, "\n".join(data) if data else None)
            if self.on_raw_frame:
                self.on_raw_frame(frame)
            frames.append(frame)
        return frames
