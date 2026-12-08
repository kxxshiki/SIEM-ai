from pydantic import BaseModel, EmailStr, Field
from datetime import datetime
from typing import Literal
from app.ml.models.user import User, UserRole


class UserRegister(BaseModel):
    username: str
    email: EmailStr
    password: str
    role: UserRole = UserRole.user


class UserOut(BaseModel):
    id: int
    username: str
    email: str
    full_name: str | None = None
    role: UserRole
    created_at: datetime

    class Config:
        from_attributes = True  # allows reading directly from SQLAlchemy objects


class Token(BaseModel):
    access_token: str
    token_type: str = "bearer"
    username: str
    role: UserRole
    email: str | None = Field(default=None, exclude_if=lambda value: value is None)
    full_name: str | None = Field(default=None, exclude_if=lambda value: value is None)
    dashboard_overview: dict | None = Field(default=None, exclude_if=lambda value: value is None)

    @classmethod
    def for_user(cls, access_token: str, user: User) -> "Token":
        return cls(access_token=access_token, username=user.username, role=user.role,
                   email=user.email, full_name=user.full_name)


class LoginChallenge(BaseModel):
    challenge_token: str
    email_masked: str
    expires_in: int
    message: str


class LoginRecovery(BaseModel):
    portal: Literal["admin", "user"]
