from app.ml.models.user import UserRole
from app.tests.helpers import GOOD_PW, bearer, login, login_portal, make_user


def test_only_admin_can_review_submitted_feedback_and_history(client):
    member = make_user("feedback-member")
    admin = make_user("feedback-admin", role=UserRole.admin)
    member_headers = bearer(login(client, member.username, GOOD_PW).json()["access_token"])
    admin_headers = bearer(login_portal(client, admin.username, GOOD_PW, "admin").json()["access_token"])
    base = "/api/v1/feedback"
    submitted = client.post(base, headers=member_headers, json={
        "username": member.username, "email": member.email, "rating": 4,
        "category": "Bug Report", "reason": "Upload progress jumped.",
    })
    assert submitted.status_code == 201
    target = f"{base}/admin/{submitted.json()['id']}"
    review = {"status": "resolved", "priority": "high", "note": "Progress display corrected."}

    assert client.get(f"{base}/admin", headers=member_headers).status_code == 403
    assert client.patch(target, headers=member_headers, json=review).status_code == 403
    before = client.get(f"{base}/admin", headers=admin_headers).json()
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
