from fastapi import APIRouter

from app.models import StrategyTemplate
from app.strategies.templates import STRATEGY_TEMPLATES

router = APIRouter(prefix="/strategy-templates", tags=["strategy-templates"])


@router.get("", response_model=list[StrategyTemplate])
def list_strategy_templates() -> list[StrategyTemplate]:
    return STRATEGY_TEMPLATES
