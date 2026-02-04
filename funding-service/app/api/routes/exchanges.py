from fastapi import APIRouter
from sqlalchemy import select

from app.database import async_session
from app.models import Exchange
from app.schemas import ExchangeOut

router = APIRouter(prefix="/exchanges", tags=["exchanges"])


@router.get("", response_model=list[ExchangeOut])
async def list_exchanges():
    async with async_session() as session:
        result = await session.execute(
            select(Exchange).where(Exchange.active.is_(True)).order_by(Exchange.slug)
        )
        return result.scalars().all()
