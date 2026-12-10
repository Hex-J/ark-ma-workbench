import json
import re
from collections import Counter

URL = re.compile(r"""https?://[^\s"'<>\\]+""", re.I)
HOME = re.compile(r"""/Users/[^/\s"'<>\\]+""")
HEADER = re.compile(r"(?im)^(Authorization:[ \t]*)([^\r\n]+)")
JSON_HEADER = re.compile(r'''(?i)("Authorization"\s*:\s*)"((?:\\.|[^"\\])*)"''')
SSE_DATA = re.compile(r"(?m)^(data: ?)([^\r\n]*)")
REDACTED = "<REDACTED>"


def sanitize(value, secrets=()):
    counts = Counter()

    def replace(kind, value):
        counts[kind] += 1
        return value

    def header(value):
        return value if value == REDACTED else replace("authorization", REDACTED)

    def clean_text(text):
        # Tool output may itself be serialized JSON nested inside SSE data.
        if "authorization" in text.lower():
            text = SSE_DATA.sub(lambda m: m[1] + clean_text(m[2]), text)
            if text.lstrip().startswith(("{", "[")):
                try:
                    obj = json.loads(text)
                except ValueError:
                    obj = None
                if obj is not None:
                    cleaned = clean(obj)
                    if cleaned != obj:
                        replacement = json.dumps(cleaned, ensure_ascii=False, separators=(",", ":"))
                        return text.replace(text.strip(), replacement, 1)
        for secret in secrets:
            if secret and secret in text:
                counts["secret"] += text.count(secret)
                text = text.replace(secret, REDACTED)
        text = URL.sub(
            lambda m: (
                replace("signed_url", "<REDACTED_SIGNED_URL>")
                if re.search(r"[?&]x-tos-", m[0], re.I)
                else m[0]
            ),
            text,
        )
        text = HEADER.sub(lambda m: m[1] + header(m[2]), text)
        text = JSON_HEADER.sub(lambda m: m[1] + json.dumps(header(m[2])), text)
        return HOME.sub(lambda _: replace("home", "<REDACTED_HOME>"), text)

    def clean(item):
        if isinstance(item, dict):
            return {
                clean_text(k): header(v) if k.lower() == "authorization" else clean(v)
                for k, v in item.items()
            }
        if isinstance(item, list):
            if len(item) == 2 and isinstance(item[0], str) and item[0].lower() == "authorization":
                return [item[0], header(item[1])]
            return [clean(v) for v in item]
        return clean_text(item) if isinstance(item, str) else item

    return clean(value), dict(counts)


def export_bundle(bundle, secrets=()):
    payload = dict(bundle)
    previous = payload.pop("redaction_summary", {})
    cleaned, counts = sanitize(payload, secrets)
    prior = {k: previous[k] for k in ("authorization", "secret", "signed_url", "home") if k in previous}
    cleaned["redaction_summary"] = dict(Counter(prior) + Counter(counts))
    return cleaned
