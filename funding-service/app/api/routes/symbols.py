from fastapi import APIRouter
from sqlalchemy import select

from app.database import async_session
from app.models import Symbol
from app.schemas import SymbolOut

router = APIRouter(prefix="/symbols", tags=["symbols"])


@router.get("", response_model=list[SymbolOut])
async def list_symbols():
    async with async_session() as session:
        result = await session.execute(select(Symbol).order_by(Symbol.name))
        return result.scalars().all()
