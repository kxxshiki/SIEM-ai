import csv
import io
from html import escape

from sqlalchemy import case, func, or_, select

from app.ml.models.audit_log import AuditLog

ACTIONS = {
    "login": ("Signed in", "Authentication", "Success"),
    "login_failed": ("Sign-in failed", "Authentication", "Failed"),
    "logout": ("Signed out", "Authentication", "Success"),
    "oauth_login": ("Signed in with a connected account", "Authentication", "Success"),
    "oauth_linked": ("Connected an account", "Authentication", "Success"),
    "login_recovery_verified": ("Verified sign-in recovery", "Authentication", "Success"),
    "password_reset": ("Reset password", "Authentication", "Success"),
    "password_changed": ("Changed password", "Authentication", "Success"),
    "password_change_requested": ("Requested a password change", "Authentication", "Recorded"),
    "session_revoked": ("Revoked a session", "Authentication", "Success"),
    "username_changed": ("Changed username", "User Management", "Success"),
    "admin_account_created": ("Created administrator", "User Management", "Success"),
    "user_active": ("Reactivated user", "User Management", "Success"),
    "user_disabled": ("Suspended user", "User Management", "Success"),
    "user_deleted": ("Deleted user", "User Management", "Success"),
    "user_approved": ("Approved user", "User Management", "Success"),
    "user_rejected": ("Rejected user", "User Management", "Success"),
    "analyst_converted_to_user": ("Converted analyst to user", "User Management", "Success"),
    "upload_logs": ("Uploaded logs", "Log Management", "Success"),
    "overwrite_log_upload": ("Replaced log upload", "Log Management", "Success"),
    "reprocess_log_upload_started": ("Started log reprocessing", "Log Management", "Started"),
    "reprocess_log_upload": ("Reprocessed logs", "Log Management", "Success"),
    "reprocess_log_upload_failed": ("Log reprocessing failed", "Log Management", "Failed"),
    "delete_log_upload": ("Deleted log upload", "Log Management", "Success"),
    "delete_log_uploads": ("Deleted log uploads", "Log Management", "Success"),
    "delete_log_upload_graph": ("Removed graph records", "Log Management", "Success"),
    "rule_created": ("Created detection rule", "Detection Rules", "Success"),
    "rule_modified": ("Modified detection rule", "Detection Rules", "Success"),
    "rule_activated": ("Activated detection rule", "Detection Rules", "Success"),
    "rule_deactivated": ("Deactivated detection rule", "Detection Rules", "Success"),
    "rule_deleted": ("Deleted detection rule", "Detection Rules", "Success"),
}

MODULES = sorted({item[1] for item in ACTIONS.values()} | {"Security Alerts", "Other Activity"})
COLUMNS = ("Timestamp (UTC)", "Admin/User", "Action", "Module", "Target", "Status")


def audit_query(range_start, date_from, date_to, module, status, search):
    query = select(AuditLog)
    if range_start:
        query = query.where(AuditLog.timestamp >= range_start)
    if date_from:
        query = query.where(AuditLog.timestamp >= date_from)
    if date_to:
        query = query.where(AuditLog.timestamp < date_to)
    action = AuditLog.action
    known = action.in_(ACTIONS)
    alert = action.startswith("alert_", autoescape=True)
    if module:
        if module == "Security Alerts":
            query = query.where(~known, alert)
        elif module == "Other Activity":
            query = query.where(~known, ~alert)
        else:
            query = query.where(action.in_([key for key, item in ACTIONS.items() if item[1] == module]))
    if status:
        matching = action.in_([key for key, item in ACTIONS.items() if item[2] == status])
        query = query.where(or_(matching, ~known) if status == "Recorded" else matching)
    if search:
        query = query.where(or_(
            AuditLog.user.icontains(search, autoescape=True),
            AuditLog.target.icontains(search, autoescape=True),
            action.icontains(search, autoescape=True),
            func.replace(action, "_", " ").icontains(search, autoescape=True),
            action.in_([key for key, item in ACTIONS.items() if any(search.lower() in field.lower() for field in item)]),
            case((alert, "Security Alerts"), else_="Other Activity").icontains(search, autoescape=True) & ~known,
            ~known if search.lower() in "recorded" else False,
        ))
    return query


def describe(row):
    label, module, status = ACTIONS.get(row.action, (
        row.action.replace("_", " "), "Security Alerts" if row.action.startswith("alert_") else "Other Activity", "Recorded",
    ))
    return dict(id=row.id, user=row.user, action=row.action, target=row.target,
                timestamp=row.timestamp, label=label, module=module, status=status)


def export_audit(rows, export_format):
    def values(row):
        event = describe(row)
        return (row.timestamp.isoformat(sep=" ", timespec="seconds") if row.timestamp else "",
                row.user, event["label"], event["module"], row.target or "", event["status"])

    if export_format == "csv":
        output = io.StringIO()
        writer = csv.writer(output)
        writer.writerow(COLUMNS)
        for row in rows:
            writer.writerow(["'" + value if value.lstrip().startswith(("=", "+", "-", "@")) or
                             value.startswith(("\t", "\r", "\n")) else value for value in values(row)])
        return output.getvalue()

    output = io.StringIO()
    output.write('<!doctype html><html lang="en"><meta charset="utf-8"><title>SIEM Audit Log</title>'
                 '<style>body{font:12px system-ui;color:#111}table{border-collapse:collapse;width:100%}'
                 'th,td{border:1px solid #aaa;padding:6px;text-align:left;overflow-wrap:anywhere}'
                 'tr{break-inside:avoid}thead{display:table-header-group}@page{size:landscape;margin:12mm}</style>'
                 '<h1>SIEM Audit Log</h1><table><thead><tr>')
    output.write("".join(f"<th>{column}</th>" for column in COLUMNS))
    output.write("</tr></thead><tbody>")
    for row in rows:
        output.write("<tr>" + "".join(f"<td>{escape(value)}</td>" for value in values(row)) + "</tr>")
    output.write("</tbody></table></html>")
    return output.getvalue()
