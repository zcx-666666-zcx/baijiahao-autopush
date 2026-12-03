"""Validate the client's observed Baijiahao submission evidence."""

from urllib.parse import urlsplit


def valid_submission_evidence(details: dict) -> bool:
    if details.get("clicked") is not True or details.get("publish_confirmed") is not True:
        return False
    value = details.get("url")
    if not isinstance(value, str) or any(ord(char) < 32 or char == "\\" for char in value):
        return False
    try:
        url = urlsplit(value)
        if (url.scheme != "https" or url.hostname != "baijiahao.baidu.com" or
                url.port not in (None, 443) or url.username is not None or url.password is not None):
            return False
    except ValueError:
        return False
    if "%" in url.path or any(segment in {".", ".."} for segment in url.path.split("/")):
        return False
    evidence = details.get("evidence")
    if evidence == "success_url":
        return url.path == "/builder/rc/clue" or url.path.startswith("/builder/rc/clue/")
    if evidence == "success_text":
        return url.path == "/builder/rc/edit"
    return False
