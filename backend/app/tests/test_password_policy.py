import pytest

from app.core.password_policy import password_problems

GOOD = "Str0ng!Passphrase#42"


def test_good_password_passes():
    assert password_problems(GOOD) == []


@pytest.mark.parametrize("pw, fragment", [
    ("Sh0rt!Ab", "12 characters"),
    ("alllowercase123!", "uppercase"),
    ("ALLUPPERCASE123!", "lowercase"),
    ("NoDigitsHere!!Abc", "digit"),
    ("NoSpecialChars1234Abc", "special"),
    ("Password1234!", "common"),
    ("A1!" + "a" * 130, "At most 128"),
])
def test_bad_passwords_rejected(pw, fragment):
    assert any(fragment in p for p in password_problems(pw))


def test_password_containing_username_rejected():
    assert any("username" in p for p in password_problems("Alice#Strong99xyz", username="alice"))


