"""Read-only investigation. Providers rank allowlisted review steps using abstract signals."""

import hashlib
import re
import logging
import threading
from dataclasses import dataclass
from datetime import timedelta
from time import monotonic
from typing import Literal, TypedDict

import httpx
from fastapi import HTTPException
from langchain_core.prompts import PromptTemplate
from langgraph.graph import END, START, StateGraph
from langsmith import tracing_context
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from app.config import settings
from app.core import limiter, ttl_cache
from app.core.scope import DataScope
from app.models.alert import Alert
from app.models.log_entry import LogEntry
from app.models.mitre_technique import MitreTechnique

Focus = Literal["overview", "correlation", "mitre", "critical", "recurring", "suspicious_ips", "brute_force",
                "risk", "spam", "historical", "false_positives", "remediation", "incident_summary"]
FOCUS_LABELS = {
    "overview": "Evidence summary", "correlation": "Alert correlation", "mitre": "Recorded MITRE mappings",
    "critical": "Critical threats", "recurring": "Recurring attacks", "suspicious_ips": "Alerts sharing a source IP",
    "brute_force": "Brute-force evidence", "risk": "Risk assessment", "spam": "Recorded spam detections",
    "historical": "Historical threat patterns", "false_positives": "Recorded false positives",
    "remediation": "Recorded remediation", "incident_summary": "Incident evidence",
}
Step = Literal["review_source", "compare_related", "review_mapping"]
STEPS = {
    "review_source": "Review the source event and verify its context before drawing a conclusion.",
    "compare_related": "Compare events sharing a source indicator within the selected time window.",
    "review_mapping": "Compare the recorded MITRE ATT&CK mapping with the evidence and document any gaps.",
}
MAX_EVENTS = 8
RECENT_ALERT_LIMIT = 1000
ALLOWED_TYPES = frozenset({"brute_force", "login_success", "sql_injection", "port_scan", "ddos", "malware",
                          "unauthorized_access", "powershell_activity", "process_creation", "general", "connection",
                          "spam"})


class Recommendation(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    step: Step
    references: list[int] = Field(min_length=1, max_length=MAX_EVENTS)


class ProviderAnswer(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    recommendations: list[Recommendation] = Field(min_length=1, max_length=3)


class Signal(BaseModel):
    """Complete outbound allowlist. No DB identifiers, text, times, addresses, or classifications."""
    reference: int
    correlated: bool
    mapped: bool


class Outbound(BaseModel):
    focus: Focus
    signals: list[Signal]


@dataclass(frozen=True)
class Evidence:
    log_id: int
    event_type: str
    technique: str | None
    correlated: bool
    alert_id: int | None = None
    severity: str | None = None
    status: str | None = None
    risk: float | None = None
    remediation: str | None = None


class InvestigationResult(BaseModel):
    success: bool = True
    model: str
    provider: str
    analysis: str
    execution_time_seconds: float
    cached: bool = False
    evidence_count: int


class Workflow(TypedDict, total=False):
    db: Session
    scope: DataScope
    alert_id: int | None
    focus: Focus
    account_id: int
    evidence: list[Evidence]
    outbound: Outbound
    answer: ProviderAnswer | None
    result: InvestigationResult
    started: float
    cached: bool


def _visible_logs(query, scope: DataScope):
    return query if scope.unrestricted else query.where(LogEntry.upload_id.in_(scope.upload_ids))


def _retrieve(state: Workflow) -> dict:
    db, scope, alert_id = state["db"], state["scope"], state["alert_id"]
    focus = state["focus"]
    event_time = func.coalesce(LogEntry.timestamp, LogEntry.created_at)
    base = select(LogEntry.id, LogEntry.event_type, LogEntry.ip_address, LogEntry.device, event_time.label("created_at"))
    rows = _visible_logs(base, scope)
    if alert_id is None and not scope.unrestricted:
        evidence = db.execute(rows.order_by(LogEntry.id.desc()).limit(MAX_EVENTS)).all()
    elif alert_id is None:
        scoped_alerts = select(Alert.log_id).join(LogEntry, Alert.log_id == LogEntry.id)
        if not scope.unrestricted:
            scoped_alerts = scoped_alerts.where(Alert.upload_id.in_(scope.upload_ids), Alert.upload_id == LogEntry.upload_id)
        alert_criteria = {
            "critical": func.lower(Alert.severity) == "critical",
            "brute_force": or_(func.lower(Alert.alert_type).in_(("brute_force", "brute force", "brute-force")),
                               func.lower(LogEntry.event_type) == "brute_force"),
            "mitre": Alert.mitre_technique_fk.is_not(None),
            "spam": or_(Alert.alert_type.icontains("spam"), func.lower(LogEntry.event_type) == "spam"),
            "false_positives": Alert.status == "FALSE_POSITIVE",
            "remediation": Alert.recommended_action.is_not(None) & (Alert.recommended_action != ""),
            "incident_summary": Alert.id.is_not(None),
        }
        if focus in alert_criteria:
            rows = rows.where(LogEntry.id.in_(scoped_alerts.where(alert_criteria[focus])))
        if focus in {"recurring", "suspicious_ips", "correlation"}:
            recent = (scoped_alerts.with_only_columns(Alert.log_id, LogEntry.ip_address, LogEntry.device, LogEntry.event_type)
                      .order_by(Alert.id.desc()).limit(RECENT_ALERT_LIMIT).cte("recent_authorized_alerts")
                      .prefix_with("MATERIALIZED", dialect="postgresql"))

            def repeated(column):
                return (select(column).where(column.notin_(("", "unknown", "0.0.0.0", "::")))
                        .group_by(column).having(func.count(func.distinct(recent.c.log_id)) > 1))

            matching = {
                "recurring": recent.c.event_type.in_(repeated(recent.c.event_type)),
                "suspicious_ips": recent.c.ip_address.in_(repeated(recent.c.ip_address)),
                "correlation": or_(recent.c.ip_address.in_(repeated(recent.c.ip_address)),
                                   recent.c.device.in_(repeated(recent.c.device))),
            }
            rows = rows.where(LogEntry.id.in_(select(recent.c.log_id).where(matching[focus])))
        if focus == "historical":
            rows = rows.where(LogEntry.timestamp.is_not(None)).order_by(LogEntry.timestamp.asc(), LogEntry.id.asc())
        elif focus == "risk":
            highest = (scoped_alerts.with_only_columns(Alert.log_id.label("id"), Alert.risk_score.label("risk"))
                       .order_by(Alert.risk_score.desc(), Alert.id.desc()).limit(MAX_EVENTS * 4).subquery())
            ranked = select(highest.c.id, func.max(highest.c.risk).label("risk")).group_by(highest.c.id).subquery()
            rows = rows.join(ranked, ranked.c.id == LogEntry.id).order_by(ranked.c.risk.desc(), LogEntry.id.desc())
        else:
            rows = rows.order_by(LogEntry.id.desc())
        evidence = db.execute(rows.limit(MAX_EVENTS)).all()
    else:
        anchor_query = rows.join(Alert, Alert.log_id == LogEntry.id).where(Alert.id == alert_id)
        if not scope.unrestricted:
            anchor_query = anchor_query.where(Alert.upload_id == LogEntry.upload_id)
        anchor = db.execute(anchor_query).one_or_none()
        if anchor is None:
            raise HTTPException(404, "Alert not found")
        evidence = [anchor]
        indicators = [col == val for col, val in ((LogEntry.ip_address, anchor.ip_address), (LogEntry.device, anchor.device))
                      if val and val not in {"unknown", "0.0.0.0"}]
        if indicators and anchor.created_at:
            evidence.extend(db.execute(rows.where(LogEntry.id != anchor.id, or_(*indicators),
                                                   event_time.between(anchor.created_at - timedelta(hours=24),
                                                                      anchor.created_at + timedelta(hours=24)))
                                       .order_by(LogEntry.id.desc()).limit(MAX_EVENTS - 1)).all())
    if not evidence:
        return {"evidence": []}
    mappings = select(Alert.id, Alert.log_id, MitreTechnique.technique_id, Alert.severity, Alert.status,
                      Alert.risk_score, Alert.recommended_action).outerjoin(
        MitreTechnique, Alert.mitre_technique_fk == MitreTechnique.id,
    ).join(LogEntry, Alert.log_id == LogEntry.id).where(Alert.log_id.in_([row.id for row in evidence]))
    if not scope.unrestricted:
        mappings = mappings.where(Alert.upload_id == LogEntry.upload_id)
    recorded = {}
    order = [(Alert.id == alert_id).desc()] if alert_id is not None else []
    for item in db.execute(mappings.order_by(*order, Alert.id.desc())):
        recorded.setdefault(item.log_id, item)
    def related(row):
        return any(
            other.id != row.id and row.created_at and other.created_at
            and abs(row.created_at - other.created_at) <= timedelta(hours=24)
            and any(value and value not in {"unknown", "0.0.0.0"} and value == other_value
                    for value, other_value in ((row.ip_address, other.ip_address), (row.device, other.device)))
            for other in evidence
        )

    result = []
    for row in evidence:
        item = recorded.get(row.id)
        technique = item.technique_id if item else None
        result.append(Evidence(row.id, row.event_type if row.event_type in ALLOWED_TYPES else "general",
                               technique if technique and re.fullmatch(r"T\d{4}(?:\.\d{3})?", technique) else None,
                               related(row), item.id if item and scope.unrestricted else None,
                               item.severity if item and scope.unrestricted else None,
                               item.status if item and scope.unrestricted else None,
                               item.risk_score if item and scope.unrestricted else None,
                               item.recommended_action if item and focus == "remediation" else None))
    return {"evidence": result}


def _sanitize(state: Workflow) -> dict:
    # Release the read transaction before making any network request.
    state["db"].rollback()
    return {"outbound": Outbound(focus=state["focus"], signals=[
        Signal(reference=index, correlated=row.correlated, mapped=bool(row.technique))
        for index, row in enumerate(state["evidence"], 1)
    ])}


PROMPT = PromptTemplate.from_template(
    "Select up to three review steps for these abstract SIEM signals. Return JSON only, "
    'with a recommendations array containing objects with step and references. '
    "Steps: review_source, compare_related (correlated signals only), review_mapping (mapped signals only). "
    "References must be numeric signal references. No prose, verdicts, severity changes or actions.\n{signals}"
)
_provider_lock = threading.Lock()
_quota_until = 0.0
logger = logging.getLogger("siem.ai")


def _provider_request(outbound: Outbound) -> ProviderAnswer:
    prompt = PROMPT.format(signals=outbound.model_dump_json())
    with httpx.Client(timeout=httpx.Timeout(20, connect=5), trust_env=False) as client:
        if settings.AI_PROVIDER == "ollama":
            response = client.post("http://127.0.0.1:11434/api/generate", json={
                "model": settings.OLLAMA_MODEL, "prompt": prompt, "stream": False, "format": "json",
                "options": {"num_predict": 512, "temperature": 0},
            })
        else:
            key = settings.GEMINI_API_KEY.get_secret_value()
            if not key:
                raise HTTPException(503, "Gemini is not configured on the server.")
            model = settings.GEMINI_MODEL
            if model.startswith("gemini-3"):
                thinking = {"thinkingConfig": {"thinkingLevel": "MINIMAL" if "flash-lite" in model else "LOW"}}
            elif model.startswith("gemini-2.5-"):
                thinking = {"thinkingConfig": {"thinkingBudget": 0}}
            else:
                thinking = {}
            response = client.post(
                f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent",
                headers={"x-goog-api-key": key}, json={
                    "contents": [{"parts": [{"text": prompt}]}],
                    "generationConfig": {"maxOutputTokens": 512, "temperature": 0, **thinking,
                                         "responseMimeType": "application/json", "responseSchema": {
                                             "type": "OBJECT", "required": ["recommendations"], "properties": {
                                                 "recommendations": {"type": "ARRAY", "items": {
                                                     "type": "OBJECT", "required": ["step", "references"], "properties": {
                                                         "step": {"type": "STRING", "enum": list(STEPS)},
                                                         "references": {"type": "ARRAY", "items": {"type": "INTEGER"}},
                                                     },
                                                 }},
                                             },
                                         }},
                },
            )
    if response.status_code == 429:
        logger.warning("AI provider quota response: provider=%s model=%s status=429", settings.AI_PROVIDER, settings.GEMINI_MODEL)
        raise HTTPException(429, "AI provider quota exhausted. Try again later.", headers={"Retry-After": "60"})
    if response.is_error:
        # Provider bodies can contain request metadata; never log or return them.
        logger.warning("AI provider rejected request: provider=%s model=%s status=%s", settings.AI_PROVIDER,
                       settings.GEMINI_MODEL if settings.AI_PROVIDER == "gemini" else settings.OLLAMA_MODEL,
                       response.status_code)
        if response.status_code in (400, 404):
            raise HTTPException(503, "AI provider configuration or model is unavailable. Check the configured model and retry.")
        if response.status_code in (401, 403):
            raise HTTPException(503, "AI provider authorization failed. Check server credentials and retry.")
    response.raise_for_status()
    payload = response.json()
    if settings.AI_PROVIDER == "ollama":
        raw = payload["response"]
    else:
        candidate = payload["candidates"][0]
        if candidate.get("finishReason") != "STOP":
            raise ValueError("Incomplete provider response")
        raw = "".join(part.get("text", "") for part in candidate["content"]["parts"] if not part.get("thought"))
    if not isinstance(raw, str) or len(raw) > 4096:
        raise ValueError("Invalid provider response length")
    answer = ProviderAnswer.model_validate_json(raw)
    _validate_references(answer, outbound)
    return answer


def _validate_references(answer: ProviderAnswer, outbound: Outbound):
    signals = {signal.reference: signal for signal in outbound.signals}
    for item in answer.recommendations:
        for number in item.references:
            signal = signals.get(number)
            if (signal is None or (item.step == "compare_related" and not signal.correlated)
                    or (item.step == "review_mapping" and not signal.mapped)):
                raise ValueError("Unsupported recommendation reference")


def _analyze(state: Workflow) -> dict:
    global _quota_until
    outbound = state["outbound"]
    if not outbound.signals:
        return {"answer": None, "cached": False}
    provider = settings.AI_PROVIDER
    model = settings.GEMINI_MODEL if provider == "gemini" else settings.OLLAMA_MODEL
    digest = hashlib.sha256(repr((provider, model, state["account_id"], state["scope"].key,
                                  state["evidence"], outbound.model_dump_json())).encode()).hexdigest()
    from_cache = True

    def call():
        nonlocal from_cache
        global _quota_until
        from_cache = False
        if provider == "gemini" and not settings.GEMINI_API_KEY.get_secret_value():
            raise HTTPException(503, "Gemini is not configured on the server.")
        if provider == "gemini" and monotonic() < _quota_until:
            raise HTTPException(429, "AI provider quota exhausted. Try again later.", headers={"Retry-After": "60"})
        account_key = f"ai:{provider}:account:{state['account_id']}"
        global_key = f"ai:{provider}:daily"
        if limiter.count(account_key) >= 4 or limiter.count(global_key) >= settings.AI_DAILY_REQUEST_LIMIT:
            raise HTTPException(429, "AI analysis limit reached. Try again later.")
        if limiter.hit(account_key, 60) > 4 or limiter.hit(global_key, 86400) > settings.AI_DAILY_REQUEST_LIMIT:
            raise HTTPException(429, "AI analysis limit reached. Try again later.")
        try:
            return _provider_request(outbound)
        except HTTPException as exc:
            if provider == "gemini" and exc.status_code == 429:
                _quota_until = monotonic() + 60
            raise
        except httpx.HTTPError as exc:
            logger.warning("AI provider connection failed: provider=%s model=%s error=%s",
                           provider, model, type(exc).__name__)
            raise HTTPException(503, "The configured AI provider is unavailable.") from None
        except (ValueError, ValidationError, KeyError, IndexError, AttributeError, TypeError):
            raise HTTPException(502, "AI response could not be validated. No recommendation was published.") from None

    if not _provider_lock.acquire(timeout=0.2):
        raise HTTPException(429, "Another AI analysis is running. Try again shortly.", headers={"Retry-After": "2"})
    try:
        answer = ttl_cache.cached(f"ai:v1:{digest}", 600, call)
    finally:
        _provider_lock.release()
    return {"answer": answer, "cached": from_cache}


def _publish(state: Workflow) -> dict:
    evidence = state["evidence"]
    answer = state["answer"]
    provider, model = provider_details()
    summary = f"No authorized PostgreSQL evidence matched {FOCUS_LABELS[state['focus']].lower()}."
    if answer is not None:
        _validate_references(answer, state["outbound"])
        lines = [f"E{index} · Event {row.log_id} · {row.event_type.replace('_', ' ')}"
                 + (f" · Alert A-{row.alert_id} · {row.severity} · {row.status} · risk {row.risk:g}"
                    if row.alert_id and row.risk is not None else "")
                 + (f" · recorded MITRE {row.technique}" if row.technique else "")
                 + (" · shares a source indicator within 24 hours" if row.correlated else "")
                 for index, row in enumerate(evidence, 1)]
        guidance = [f"{STEPS[item.step]} ({', '.join(f'E{number}' for number in item.references)})"
                    for item in answer.recommendations]
        summary = f"{FOCUS_LABELS[state['focus']]}\nPostgreSQL evidence\n" + "\n".join(lines)
        mitigations = [f"E{index} · {row.remediation}" for index, row in enumerate(evidence, 1) if row.remediation]
        if mitigations:
            summary += "\n\nRecorded remediation\n" + "\n".join(mitigations)
        summary += "\n\nAI review recommendations\n" + "\n".join(guidance)
    if (state["scope"].unrestricted and state["alert_id"] is None
            and state["focus"] in {"recurring", "suspicious_ips", "correlation"}):
        summary += f"\n\nCompared up to {RECENT_ALERT_LIMIT:,} of the latest authorized alerts."
    return {"result": InvestigationResult(provider=provider, model=model, analysis=summary,
                                           evidence_count=len(evidence), cached=state["cached"],
                                           execution_time_seconds=round(monotonic() - state["started"], 3))}


def provider_details() -> tuple[str, str]:
    provider = settings.AI_PROVIDER
    return provider, settings.GEMINI_MODEL if provider == "gemini" else settings.OLLAMA_MODEL


_workflow = StateGraph(Workflow)
for name, node in (("retrieve", _retrieve), ("sanitize", _sanitize), ("analyze", _analyze), ("publish", _publish)):
    _workflow.add_node(name, node)
for origin, destination in zip((START, "retrieve", "sanitize", "analyze", "publish"),
                               ("retrieve", "sanitize", "analyze", "publish", END)):
    _workflow.add_edge(origin, destination)
_graph = _workflow.compile()


def investigate(db: Session, scope: DataScope, account_id: int, focus: Focus = "overview",
                alert_id: int | None = None) -> InvestigationResult:
    # Disable traces even if a developer has enabled LangSmith in their shell.
    with tracing_context(enabled=False):
        return _graph.invoke({"db": db, "scope": scope, "account_id": account_id, "focus": focus,
                              "alert_id": alert_id, "started": monotonic()})["result"]
