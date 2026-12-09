from concurrent.futures import ThreadPoolExecutor
from time import perf_counter
from uuid import uuid4

from app.ml.models.user import UserRole
from app.tests.helpers import GOOD_PW, bearer, login, login_portal, make_user


def test_only_admin_can_review_submitted_feedback_and_history(client):
    member = make_user("feedback-member")
    admin = make_user("feedback-admin", role=UserRole.admin)
    member_headers = bearer(login(client, member.username, GOOD_PW).json()["access_token"])
    admin_headers = bearer(login_portal(client, admin.username, GOOD_PW, "admin").json()["access_token"])
    base = "/api/v1/feedback"
    payload = {
        "username": "spoofed", "email": "spoofed@example.org", "rating": 4,
        "category": "Bug Report", "reason": "Upload progress jumped.",
    }
    key_headers = {**member_headers, "Idempotency-Key": str(uuid4())}
    start = perf_counter()
    with ThreadPoolExecutor(max_workers=2) as pool:
        submitted, replay = list(pool.map(lambda _: client.post(base, headers=key_headers, json=payload), range(2)))
    print(f"Concurrent feedback pair {(perf_counter() - start) * 1000:.1f} ms")
    assert submitted.status_code == replay.status_code == 201
    assert submitted.json()["id"] == replay.json()["id"]
    assert client.post(base, headers=key_headers, json={**payload, "rating": 1}).status_code == 409
    target = f"{base}/admin/{submitted.json()['id']}"
    review = {"status": "resolved", "priority": "high", "note": "Private engineering note.", "response": "Progress display corrected."}

    assert client.get(f"{base}/admin", headers=member_headers).status_code == 403
    assert client.patch(target, headers=member_headers, json=review).status_code == 403
    before = client.get(f"{base}/admin", headers=admin_headers).json()
    feed = "/api/v1/notifications"
    member_notice = client.get(feed, headers=member_headers).json()
    admin_notice = client.get(feed, headers=admin_headers).json()
    assert [item["title"] for item in member_notice["items"]] == ["Feedback submitted"]
    assert not member_notice["popups"]
    assert [item["title"] for item in admin_notice["items"]] == ["New feedback"]
    assert client.get(f"{feed}/{member_notice['items'][0]['id']}", headers=admin_headers).status_code == 404
    assert client.get(f"{feed}/{admin_notice['items'][0]['id']}", headers=member_headers).status_code == 404
    assert before["records"][0]["email"] == member.email
    assert before["records"][0]["username"] == member.username
    assert before["counts"] == {"pending": 1}
    assert before["average_rating"] == 4
    assert before["categories"] == [{"name": "Bug Report", "count": 1}]
    assert before["records"][0]["priority"] == "medium"
    assert client.patch(target, headers=admin_headers, json=review).json()["status"] == "resolved"
    after = client.get(f"{base}/admin", headers=admin_headers, params={
        "status": "resolved", "category": "Bug Report", "search": "JUMPED",
    }).json()
    assert after["total"] == 1 and after["records"][0]["priority"] == "high"
    assert after["average_resolution_days"] is not None
    assert after["rating_trend"][0]["value"] == 4
    assert after["history"][0]["actor"] == admin.username
    assert after["history"][0]["note"] == review["note"]
    assert client.get(f"{base}/admin?status=pending", headers=admin_headers).json()["records"] == []
    assert client.patch(target, headers=admin_headers, json=review).status_code == 200
    notices = client.get(feed, headers=member_headers).json()
    assert len(notices["popups"]) == 1
    assert review["response"] in notices["popups"][0]["description"]
    assert review["note"] not in str(notices)
    assert client.post(f"{feed}/read-all", headers=admin_headers).status_code == 204
    assert client.get(feed, headers=admin_headers).json()["unread_count"] == 0
    assert client.get(feed, headers=member_headers).json()["unread_count"] == 2
