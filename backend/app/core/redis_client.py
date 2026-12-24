
"""
Redis client utilities for caching, rate limiting, and rule-engine counters.
"""

import json
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import parse_qs, urlsplit

import redis

from app.config import settings


redis_client = None

if settings.REDIS_ENABLED:
    redis_options = {}
    parsed = urlsplit(settings.REDIS_URL)
    ca_file = (parse_qs(parsed.query).get("ssl_ca_certs") or [None])[0]
    if parsed.scheme == "rediss":
        redis_options.update(ssl_cert_reqs="required", ssl_check_hostname=True)
    if ca_file:
        redis_options["ssl_ca_certs"] = ca_file
    redis_client = redis.from_url(
        settings.REDIS_URL,
        decode_responses=True,
        socket_connect_timeout=2,
        socket_timeout=2,
        health_check_interval=30,
        **redis_options,
    )


# ---------------------------------------------------------------------------
# INTERNAL HELPERS
# ---------------------------------------------------------------------------

def _validate_ttl(ttl_seconds: int) -> None:
    """Ensure Redis expiration values are valid."""
    if isinstance(ttl_seconds, bool) or not isinstance(ttl_seconds, int):
        raise TypeError("ttl_seconds must be an integer")

    if ttl_seconds <= 0:
        raise ValueError("ttl_seconds must be greater than zero")


def _validate_counter_items(
    items: List[Tuple[str, int]],
) -> None:
    """Validate counter keys and their expiration values."""
    for item in items:
        if not isinstance(item, tuple) or len(item) != 2:
            raise ValueError(
                "Each counter item must be a (key, ttl_seconds) tuple"
            )

        key, ttl_seconds = item

        if not isinstance(key, str) or not key:
            raise ValueError("Redis counter keys must be non-empty strings")

        _validate_ttl(ttl_seconds)


# ---------------------------------------------------------------------------
# CACHE
# ---------------------------------------------------------------------------

def cache_set(
    key: str,
    value: Any,
    ttl_seconds: int = 60,
) -> None:
    """Store a JSON-serializable value with a time-to-live."""
    if not key:
        raise ValueError("Cache key must not be empty")

    _validate_ttl(ttl_seconds)

    if redis_client is None:
        return

    redis_client.setex(
        name=key,
        time=ttl_seconds,
        value=json.dumps(value),
    )


def cache_get(key: str) -> Optional[Any]:
    """Retrieve and decode a cached JSON value."""
    if not key:
        raise ValueError("Cache key must not be empty")

    if redis_client is None:
        return None

    raw_value = redis_client.get(key)

    if raw_value is None:
        return None

    return json.loads(raw_value)


def cache_delete(key: str) -> None:
    """Delete a cached value."""
    if not key:
        raise ValueError("Cache key must not be empty")

    if redis_client is not None:
        redis_client.delete(key)


# ---------------------------------------------------------------------------
# RATE LIMITING
# ---------------------------------------------------------------------------

def rate_limit_check(
    key: str,
    max_attempts: int,
    window_seconds: int,
) -> bool:
    """
    Return True when the request is within the configured limit.

    If Redis is disabled, allow the request. This is a fail-open policy.
    """
    if not key:
        raise ValueError("Rate-limit key must not be empty")

    if isinstance(max_attempts, bool) or not isinstance(max_attempts, int):
        raise TypeError("max_attempts must be an integer")

    if max_attempts < 0:
        raise ValueError("max_attempts cannot be negative")

    _validate_ttl(window_seconds)

    if redis_client is None:
        return True

    pipe = redis_client.pipeline(transaction=True)
    pipe.incr(key)
    pipe.expire(key, window_seconds, nx=True)

    results = pipe.execute()

    return int(results[0]) <= max_attempts


# ---------------------------------------------------------------------------
# SINGLE COUNTER
# ---------------------------------------------------------------------------

def increment_and_get_count(
    key: str,
    ttl_seconds: int,
) -> int:
    """Increment a Redis counter and return its new value."""
    if not key:
        raise ValueError("Counter key must not be empty")

    _validate_ttl(ttl_seconds)

    if redis_client is None:
        return 0

    pipe = redis_client.pipeline(transaction=True)
    pipe.incr(key)
    pipe.expire(key, ttl_seconds, nx=True)

    results = pipe.execute()

    return int(results[0])


# ---------------------------------------------------------------------------
# BATCH COUNTERS — COMPATIBILITY API
# ---------------------------------------------------------------------------

def increment_and_get_counts_batch(
    items: List[Tuple[str, int]],
) -> Dict[str, int]:
    """
    Increment counters in a pipeline.

    Returns one final count per unique key. Duplicate keys overwrite earlier
    values in the returned dictionary, so use the per-item API when matching
    counts to individual log entries.
    """
    if not items:
        return {}

    _validate_counter_items(items)

    if redis_client is None:
        return {key: 0 for key, _ in items}

    pipe = redis_client.pipeline(transaction=False)

    for key, ttl_seconds in items:
        pipe.incr(key)
        pipe.expire(key, ttl_seconds, nx=True)

    results = pipe.execute()

    counts: Dict[str, int] = {}

    for index, (key, _) in enumerate(items):
        counts[key] = int(results[index * 2])

    return counts


# ---------------------------------------------------------------------------
# BATCH COUNTERS — PER-ITEM API
# ---------------------------------------------------------------------------

def increment_and_get_counts_batch_per_item(
    items: List[Tuple[str, int]],
) -> List[int]:
    """
    Increment each counter and return one count per input item, in order.

    Duplicate keys are supported. Each result corresponds to that item's
    INCR operation, including earlier increments to the same key in the
    current pipeline.

    If Redis is disabled, return zero counts. Consequently, threshold-based
    correlation is unavailable until Redis is enabled and connected.
    """
    if not items:
        return []

    _validate_counter_items(items)

    if redis_client is None:
        return [0] * len(items)

    pipe = redis_client.pipeline(transaction=False)

    for key, ttl_seconds in items:
        pipe.incr(key)
        pipe.expire(key, ttl_seconds, nx=True)

    results = pipe.execute()

    counts = [
        int(results[index * 2])
        for index in range(len(items))
    ]

    if len(counts) != len(items):
        raise RuntimeError(
            "Redis batch counter returned an unexpected number of results"
        )

    return counts


def get_counts_batch_per_item(items: List[Tuple[str, int]]) -> List[int]:
    """Read current correlation counters without changing them during reanalysis."""
    if not items:
        return []
    _validate_counter_items(items)
    if redis_client is None:
        return [0] * len(items)
    values = redis_client.mget([key for key, _ in items])
    return [int(value or 0) for value in values]
