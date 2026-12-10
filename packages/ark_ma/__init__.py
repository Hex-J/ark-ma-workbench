from .models import SessionView, UnknownSessionEvent, parse_event
from .reducer import fold

__all__ = ["ManagedArk", "SessionView", "UnknownSessionEvent", "fold", "parse_event"]


def __getattr__(name):
    if name == "ManagedArk":
        from .client import ManagedArk

        return ManagedArk
    raise AttributeError(name)
