from tests.helpers import GOOD_PW, bearer, login, make_user

SUMMARY = "/api/v1/dashboard/summary"


def test_requires_login(client):
    assert client.get(SUMMARY).status_code == 401


def test_reports_no_logs_when_the_table_is_empty(client):
    make_user("bob")
    token = login(client, "bob", GOOD_PW).json()["access_token"]
    r = client.get(SUMMARY, headers=bearer(token))
    assert r.status_code == 200 and r.json()["has_data"] is False and r.json()["total_logs"] == 0
