from fastapi import APIRouter, HTTPException, status
from sqlalchemy.exc import IntegrityError
from sqlmodel import select

from app.api.deps import CurrentPrivyUser, SessionDep
from app.models import (
    ReferralCodeSet,
    ReferralMePublic,
    ReferralReferredUserPublic,
    User,
)
from app.referrals import normalize_referral_code

router = APIRouter(prefix="/referrals", tags=["referrals"])


def _build_referral_me(session: SessionDep, current_user: User) -> ReferralMePublic:
    referred_users = session.exec(
        select(User).where(User.referred_by_user_id == current_user.id)
    ).all()
    referred_users.sort(
        key=lambda user: (
            user.referred_at is not None,
            user.referred_at.isoformat() if user.referred_at else "",
            user.id.hex,
        ),
        reverse=True,
    )
    return ReferralMePublic(
        referral_code=current_user.referral_code,
        can_set_referral_code=current_user.referral_code is None,
        referred_users=[
            ReferralReferredUserPublic(
                indicator=(user.external_id or user.id.hex)[:3],
                referred_at=user.referred_at,
            )
            for user in referred_users
        ],
    )


@router.get("/me", response_model=ReferralMePublic)
def get_referral_me(session: SessionDep, current_user: CurrentPrivyUser) -> ReferralMePublic:
    return _build_referral_me(session, current_user)


@router.post("/code", response_model=ReferralMePublic, status_code=status.HTTP_201_CREATED)
def set_referral_code(
    payload: ReferralCodeSet,
    session: SessionDep,
    current_user: CurrentPrivyUser,
) -> ReferralMePublic:
    if current_user.referral_code:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Referral code can only be set once",
        )

    normalized_code = normalize_referral_code(payload.code)
    if normalized_code is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Referral code must be 4-24 chars using letters, numbers, - or _",
        )

    existing = session.exec(
        select(User).where(User.referral_code == normalized_code)
    ).first()
    if existing and existing.id != current_user.id:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Referral code already taken",
        )

    current_user.referral_code = normalized_code
    session.add(current_user)
    try:
        session.commit()
    except IntegrityError:
        session.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Referral code already taken",
        )
    session.refresh(current_user)
    return _build_referral_me(session, current_user)
