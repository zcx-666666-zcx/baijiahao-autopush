"""Time-zone aware candidate slots for a durable generation scheduler."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


def next_daily_slot(after: datetime, *, hours: list[int], minute: int = 0,
                    timezone_name: str = "Asia/Shanghai", weekdays: list[int] | None = None) -> dict[str, str]:
    """Find the next actual instant for local times; Monday is weekday zero.

    A local wall-clock slot key lets a durable scheduler deduplicate a repeated
    clock hour at a daylight-saving transition. Missing local times are skipped.
    This function does not create, execute, or persist generation tasks.
    """
    if not isinstance(after, datetime) or after.tzinfo is None or after.utcoffset() is None:
        raise ValueError("基准时间必须包含时区")
    if (not isinstance(hours, list) or not hours
            or any(type(hour) is not int or not 0 <= hour <= 23 for hour in hours)):
        raise ValueError("执行小时必须是0至23的整数列表")
    if type(minute) is not int or not 0 <= minute <= 59:
        raise ValueError("执行分钟必须在0至59之间")
    if weekdays is None:
        weekdays = list(range(7))
    if (not isinstance(weekdays, list) or not weekdays
            or any(type(day) is not int or not 0 <= day <= 6 for day in weekdays)):
        raise ValueError("执行星期必须是0至6的整数列表")
    try:
        zone = ZoneInfo(timezone_name)
    except (ZoneInfoNotFoundError, ValueError, TypeError):
        raise ValueError("时区无效") from None
    point = after.astimezone(timezone.utc).replace(second=0, microsecond=0) + timedelta(minutes=1)
    for _ in range(8 * 24 * 60 + 120):
        local = point.astimezone(zone)
        if local.weekday() in weekdays and local.hour in hours and local.minute == minute:
            return {"scheduled_for": point.isoformat(),
                    "slot_key": f"{timezone_name}:{local:%Y-%m-%dT%H:%M}"}
        point += timedelta(minutes=1)
    raise ValueError("无法计算下一执行时间")
