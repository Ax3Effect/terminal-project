from fastapi import APIRouter

from app.api.deps import CurrentPrivyUser
from app.models import UserPublic

router = APIRouter(prefix="/auth", tags=["auth"])


@router.get("/me", response_model=UserPublic)
def read_current_user(current_user: CurrentPrivyUser) -> UserPublic:
    return current_user


@router.post("/sync", response_model=UserPublic)
def sync_current_user(current_user: CurrentPrivyUser) -> UserPublic:
    return current_user
